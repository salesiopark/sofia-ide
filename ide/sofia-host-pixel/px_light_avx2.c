/* Runtime-dispatched AVX2 lighting & soft-shadow kernels for module pixel.
   Compiled as a separate translation unit with -mavx2 on x86-64 ONLY, so the rest of pixel(.exe) stays
   SSE2-baseline safe on older CPUs. Every kernel here is bit-exact with its scalar counterpart in px_light.c. */
#include <immintrin.h>
#include <string.h>

#include "px_light_internal.h"

#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2

#if defined(__GNUC__) || defined(__clang__)
#define PXL_AVX_INLINE static __attribute__((always_inline)) inline
#else
#define PXL_AVX_INLINE static inline
#endif

PXL_AVX_INLINE int64_t i64_abs(int64_t v) { return v < 0 ? -v : v; }

PXL_AVX_INLINE int range_fits_i32_affine(int64_t v0, int64_t step, int n) {
    /* Verify v0, v0 + 7*step, v0 + (n - 1)*step, and v0 + (n + 7)*step all fit signed 32-bit with zero wrap. */
    int64_t v_end;
    if (i64_abs(step) > 0x07FFFFFFll)
        return 0;
    if (i64_abs(v0) > 0x70000000ll)
        return 0;
    if (i64_abs(v0 + 7ll * step) > 0x70000000ll)
        return 0;
    v_end = v0 + (int64_t)(n - 1) * step;
    if (i64_abs(v_end) > 0x70000000ll)
        return 0;
    if (i64_abs(v_end + 8ll * step) > 0x78000000ll)
        return 0;
    return 1;
}

PXL_AVX_INLINE int width_fits_fast(int64_t t0, int64_t dt, int64_t k, int n) {
    int64_t t1 = t0 + (int64_t)(n - 1) * dt;
    int64_t tmax = t0 > t1 ? t0 : t1;
    int64_t t_sh;
    if (k < 0 || k > (1ll << 20))
        return 0;
    if (tmax <= 0)
        return 1;
    t_sh = tmax >> 16;
    if (t_sh * k > 0x7FFFFFFFll)
        return 0;
    return ((t_sh * k) >> 16) <= PXL_SOFT_RCP_MAX;
}

/* Compute 8-wide bit-exact soft_ratio(z, w) for w in [4..4096], returning 0 for inactive lanes (z <= -w).
   Matches scalar:
     if (z <= -w) -> 0 (caller skips)
     if (z >= w)  -> 256
     else         -> q = (uint32_t)(((uint64_t)|z| * soft_rcp[w]) >> 25); z >= 0 ? 128 + q : 128 - q */
PXL_AVX_INLINE __m256i soft_ratio_8x(__m256i z, __m256i w, __m256i m_act, const uint32_t *soft_rcp) {
    const __m256i all_ones = _mm256_set1_epi32(-1);
    const __m256i v_128 = _mm256_set1_epi32(128);
    const __m256i v_256 = _mm256_set1_epi32(256);

    /* z >= w  <=>  !(w > z). If all active lanes are already >= w, skip gather + mul completely! */
    __m256i m_full = _mm256_xor_si256(_mm256_cmpgt_epi32(w, z), all_ones);
    if (_mm256_movemask_epi8(_mm256_andnot_si256(m_full, m_act)) == 0)
        return _mm256_and_si256(v_256, m_act);

    /* w is guaranteed in [4..4096] for all 8 lanes -> safe unmasked gather */
    __m256i rcp = _mm256_i32gather_epi32((const int *)soft_rcp, w, 4);
    __m256i mag = _mm256_abs_epi32(z);

    /* 64-bit unsigned product (mag * rcp) >> 25 for even lanes (0,2,4,6) and odd lanes (1,3,5,7) */
    __m256i prod_e = _mm256_mul_epu32(mag, rcp);
    __m256i q_e = _mm256_srli_epi64(prod_e, 25);

    __m256i mag_o = _mm256_srli_epi64(mag, 32);
    __m256i rcp_o = _mm256_srli_epi64(rcp, 32);
    __m256i prod_o = _mm256_mul_epu32(mag_o, rcp_o);
    __m256i q_o = _mm256_slli_epi64(_mm256_srli_epi64(prod_o, 25), 32);

    __m256i q = _mm256_blend_epi32(q_e, q_o, 0xAA);

    __m256i m_neg = _mm256_srai_epi32(z, 31);
    __m256i r_pos = _mm256_add_epi32(v_128, q);
    __m256i r_neg = _mm256_sub_epi32(v_128, q);
    __m256i r = _mm256_blendv_epi8(r_pos, r_neg, m_neg);

    r = _mm256_blendv_epi8(r, v_256, m_full);
    return _mm256_and_si256(r, m_act);
}

PXL_AVX_INLINE void min_store_8u(uint8_t *dst, __m256i vis32) {
    __m256i v16 = _mm256_packus_epi32(vis32, vis32);
    __m128i lo = _mm256_castsi256_si128(v16);
    __m128i hi = _mm256_extracti128_si256(v16, 1);
    __m128i v16_8 = _mm_unpacklo_epi64(lo, hi);
    __m128i v8 = _mm_packus_epi16(v16_8, v16_8);
    __m128i old8 = _mm_loadl_epi64((const __m128i *)dst);
    __m128i out8 = _mm_min_epu8(old8, v8);
    _mm_storel_epi64((__m128i *)dst, out8);
}

int pxl_raster_soft_one_side_avx2(int x, int end, int64_t sd, int64_t ds, int64_t t, int64_t dt,
                                  int64_t k, uint32_t opacity, const uint32_t *soft_rcp, uint8_t *row) {
    int n = end - x;
    int n8;
    if (n < 8)
        return 0;
    n8 = n & ~7;
    if (!range_fits_i32_affine(sd, ds, n) || !range_fits_i32_affine(t, dt, n)
        || !width_fits_fast(t, dt, k, n))
        return 0;

    {
        const __m256i zero = _mm256_setzero_si256();
        const __m256i v_4 = _mm256_set1_epi32(4);
        const __m256i v_255 = _mm256_set1_epi32(255);
        const __m256i v_k = _mm256_set1_epi32((int32_t)k);
        const __m256i v_op = _mm256_set1_epi32((int32_t)opacity);
        const __m256i idx = _mm256_setr_epi32(0, 1, 2, 3, 4, 5, 6, 7);
        const __m256i v_ds = _mm256_set1_epi32((int32_t)ds);
        const __m256i v_dt = _mm256_set1_epi32((int32_t)dt);
        __m256i v_sd = _mm256_add_epi32(_mm256_set1_epi32((int32_t)sd), _mm256_mullo_epi32(idx, v_ds));
        __m256i v_t = _mm256_add_epi32(_mm256_set1_epi32((int32_t)t), _mm256_mullo_epi32(idx, v_dt));
        const __m256i v_ds8 = _mm256_set1_epi32((int32_t)(ds * 8));
        const __m256i v_dt8 = _mm256_set1_epi32((int32_t)(dt * 8));
        int x_cur = x, x_stop = x + n8;

        for (; x_cur < x_stop; x_cur += 8) {
            uint64_t cur8;
            memcpy(&cur8, row + x_cur, 8);
            if (cur8 != 0) {
                __m256i z = _mm256_srai_epi32(v_sd, 16);
                __m256i t_sh = _mm256_max_epi32(_mm256_srai_epi32(v_t, 16), zero);
                __m256i w = _mm256_max_epi32(_mm256_srli_epi32(_mm256_mullo_epi32(t_sh, v_k), 16), v_4);
                __m256i neg_w = _mm256_sub_epi32(zero, w);
                __m256i m_act = _mm256_cmpgt_epi32(z, neg_w);
                if (_mm256_movemask_epi8(m_act) != 0) {
                    __m256i r = soft_ratio_8x(z, w, m_act, soft_rcp);
                    __m256i occ = _mm256_srli_epi32(_mm256_mullo_epi32(r, v_op), 8);
                    __m256i vis = _mm256_sub_epi32(v_255, occ);
                    min_store_8u(row + x_cur, vis);
                }
            }
            v_sd = _mm256_add_epi32(v_sd, v_ds8);
            v_t = _mm256_add_epi32(v_t, v_dt8);
        }
        /* Overlapping 8-wide tail block: min() is idempotent so re-evaluating the overlap is 100% bit-exact. */
        if (n > n8) {
            int x_tail = end - 8;
            int64_t off = (int64_t)(n - 8);
            uint64_t cur8;
            memcpy(&cur8, row + x_tail, 8);
            if (cur8 != 0) {
                __m256i vs = _mm256_add_epi32(_mm256_set1_epi32((int32_t)(sd + off * ds)), _mm256_mullo_epi32(idx, v_ds));
                __m256i vt = _mm256_add_epi32(_mm256_set1_epi32((int32_t)(t + off * dt)), _mm256_mullo_epi32(idx, v_dt));
                __m256i z = _mm256_srai_epi32(vs, 16);
                __m256i t_sh = _mm256_max_epi32(_mm256_srai_epi32(vt, 16), zero);
                __m256i w = _mm256_max_epi32(_mm256_srli_epi32(_mm256_mullo_epi32(t_sh, v_k), 16), v_4);
                __m256i m_act = _mm256_cmpgt_epi32(z, _mm256_sub_epi32(zero, w));
                if (_mm256_movemask_epi8(m_act) != 0) {
                    __m256i r = soft_ratio_8x(z, w, m_act, soft_rcp);
                    __m256i occ = _mm256_srli_epi32(_mm256_mullo_epi32(r, v_op), 8);
                    __m256i vis = _mm256_sub_epi32(v_255, occ);
                    min_store_8u(row + x_tail, vis);
                }
            }
        }
    }
    return n;
}

int pxl_raster_soft_penumbra_fast_avx2(int x, int x_end,
                                       int64_t tL_num, int64_t tL_step,
                                       int64_t tR_num, int64_t tR_step,
                                       int64_t sdL_num, int64_t sdL_step,
                                       int64_t sdR_num, int64_t sdR_step,
                                       int64_t kL, int64_t kR, uint32_t opacity,
                                       const uint32_t *soft_rcp, uint8_t *sh_row) {
    int n = x_end - x;
    int n8;
    if (n < 8)
        return 0;
    n8 = n & ~7;
    if (!range_fits_i32_affine(tL_num, tL_step, n) || !range_fits_i32_affine(tR_num, tR_step, n)
        || !range_fits_i32_affine(sdL_num, sdL_step, n) || !range_fits_i32_affine(sdR_num, sdR_step, n)
        || !width_fits_fast(tL_num, tL_step, kL, n) || !width_fits_fast(tR_num, tR_step, kR, n))
        return 0;

    {
        const __m256i zero = _mm256_setzero_si256();
        const __m256i v_4 = _mm256_set1_epi32(4);
        const __m256i v_255 = _mm256_set1_epi32(255);
        const __m256i v_kL = _mm256_set1_epi32((int32_t)kL);
        const __m256i v_kR = _mm256_set1_epi32((int32_t)kR);
        const __m256i v_op = _mm256_set1_epi32((int32_t)opacity);
        const __m256i idx = _mm256_setr_epi32(0, 1, 2, 3, 4, 5, 6, 7);
        const __m256i v_tLs = _mm256_set1_epi32((int32_t)tL_step);
        const __m256i v_tRs = _mm256_set1_epi32((int32_t)tR_step);
        const __m256i v_sdLs = _mm256_set1_epi32((int32_t)sdL_step);
        const __m256i v_sdRs = _mm256_set1_epi32((int32_t)sdR_step);

        __m256i v_tL = _mm256_add_epi32(_mm256_set1_epi32((int32_t)tL_num), _mm256_mullo_epi32(idx, v_tLs));
        __m256i v_tR = _mm256_add_epi32(_mm256_set1_epi32((int32_t)tR_num), _mm256_mullo_epi32(idx, v_tRs));
        __m256i v_sdL = _mm256_add_epi32(_mm256_set1_epi32((int32_t)sdL_num), _mm256_mullo_epi32(idx, v_sdLs));
        __m256i v_sdR = _mm256_add_epi32(_mm256_set1_epi32((int32_t)sdR_num), _mm256_mullo_epi32(idx, v_sdRs));

        const __m256i v_tL8 = _mm256_set1_epi32((int32_t)(tL_step * 8));
        const __m256i v_tR8 = _mm256_set1_epi32((int32_t)(tR_step * 8));
        const __m256i v_sdL8 = _mm256_set1_epi32((int32_t)(sdL_step * 8));
        const __m256i v_sdR8 = _mm256_set1_epi32((int32_t)(sdR_step * 8));
        int x_cur = x, x_stop = x + n8;

        for (; x_cur < x_stop; x_cur += 8) {
            uint64_t cur8;
            memcpy(&cur8, sh_row + x_cur, 8);
            if (cur8 != 0) {
                __m256i tL = _mm256_max_epi32(_mm256_srai_epi32(v_tL, 16), zero);
                __m256i wL = _mm256_max_epi32(_mm256_srli_epi32(_mm256_mullo_epi32(tL, v_kL), 16), v_4);
                __m256i sdL = _mm256_srai_epi32(v_sdL, 16);
                __m256i m_actL = _mm256_cmpgt_epi32(sdL, _mm256_sub_epi32(zero, wL));
                if (_mm256_movemask_epi8(m_actL) != 0) {
                    __m256i tR = _mm256_max_epi32(_mm256_srai_epi32(v_tR, 16), zero);
                    __m256i wR = _mm256_max_epi32(_mm256_srli_epi32(_mm256_mullo_epi32(tR, v_kR), 16), v_4);
                    /* Preserve exact scalar right-edge floor order: -(sdR_num >> 16) */
                    __m256i sdR = _mm256_sub_epi32(zero, _mm256_srai_epi32(v_sdR, 16));
                    __m256i m_actR = _mm256_cmpgt_epi32(sdR, _mm256_sub_epi32(zero, wR));
                    __m256i m_act = _mm256_and_si256(m_actL, m_actR);
                    if (_mm256_movemask_epi8(m_act) != 0) {
                        __m256i rL = soft_ratio_8x(sdL, wL, m_act, soft_rcp);
                        __m256i rR = soft_ratio_8x(sdR, wR, m_act, soft_rcp);
                        __m256i prod = _mm256_mullo_epi32(_mm256_mullo_epi32(rL, rR), v_op);
                        __m256i occ = _mm256_min_epi32(_mm256_srli_epi32(prod, 16), v_255);
                        __m256i vis = _mm256_sub_epi32(v_255, occ);
                        min_store_8u(sh_row + x_cur, vis);
                    }
                }
            }
            v_tL = _mm256_add_epi32(v_tL, v_tL8);
            v_tR = _mm256_add_epi32(v_tR, v_tR8);
            v_sdL = _mm256_add_epi32(v_sdL, v_sdL8);
            v_sdR = _mm256_add_epi32(v_sdR, v_sdR8);
        }
        if (n > n8) {
            int x_tail = x_end - 8;
            int64_t off = (int64_t)(n - 8);
            uint64_t cur8;
            memcpy(&cur8, sh_row + x_tail, 8);
            if (cur8 != 0) {
                __m256i vtL = _mm256_add_epi32(_mm256_set1_epi32((int32_t)(tL_num + off * tL_step)), _mm256_mullo_epi32(idx, v_tLs));
                __m256i vsdL = _mm256_add_epi32(_mm256_set1_epi32((int32_t)(sdL_num + off * sdL_step)), _mm256_mullo_epi32(idx, v_sdLs));
                __m256i tL = _mm256_max_epi32(_mm256_srai_epi32(vtL, 16), zero);
                __m256i wL = _mm256_max_epi32(_mm256_srli_epi32(_mm256_mullo_epi32(tL, v_kL), 16), v_4);
                __m256i sdL = _mm256_srai_epi32(vsdL, 16);
                __m256i m_actL = _mm256_cmpgt_epi32(sdL, _mm256_sub_epi32(zero, wL));
                if (_mm256_movemask_epi8(m_actL) != 0) {
                    __m256i vtR = _mm256_add_epi32(_mm256_set1_epi32((int32_t)(tR_num + off * tR_step)), _mm256_mullo_epi32(idx, v_tRs));
                    __m256i vsdR = _mm256_add_epi32(_mm256_set1_epi32((int32_t)(sdR_num + off * sdR_step)), _mm256_mullo_epi32(idx, v_sdRs));
                    __m256i tR = _mm256_max_epi32(_mm256_srai_epi32(vtR, 16), zero);
                    __m256i wR = _mm256_max_epi32(_mm256_srli_epi32(_mm256_mullo_epi32(tR, v_kR), 16), v_4);
                    __m256i sdR = _mm256_sub_epi32(zero, _mm256_srai_epi32(vsdR, 16));
                    __m256i m_actR = _mm256_cmpgt_epi32(sdR, _mm256_sub_epi32(zero, wR));
                    __m256i m_act = _mm256_and_si256(m_actL, m_actR);
                    if (_mm256_movemask_epi8(m_act) != 0) {
                        __m256i rL = soft_ratio_8x(sdL, wL, m_act, soft_rcp);
                        __m256i rR = soft_ratio_8x(sdR, wR, m_act, soft_rcp);
                        __m256i prod = _mm256_mullo_epi32(_mm256_mullo_epi32(rL, rR), v_op);
                        __m256i occ = _mm256_min_epi32(_mm256_srli_epi32(prod, 16), v_255);
                        __m256i vis = _mm256_sub_epi32(v_255, occ);
                        min_store_8u(sh_row + x_tail, vis);
                    }
                }
            }
        }
    }
    return n;
}

/* ---------------------------------------------------------------- P3: Point & Directional AVX2 kernels */

PXL_AVX_INLINE uint16_t sat_add16_s(uint16_t a, uint32_t b) {
    uint32_t s = (uint32_t)a + b;
    return s > 65535u ? 65535u : (uint16_t)s;
}

PXL_AVX_INLINE void sat_add_8u16(uint16_t *dst, __m256i add32) {
    __m256i p16 = _mm256_packus_epi32(add32, add32);
    __m128i lo = _mm256_castsi256_si128(p16);
    __m128i hi = _mm256_extracti128_si256(p16, 1);
    __m128i v16 = _mm_unpacklo_epi64(lo, hi);
    __m128i cur = _mm_loadu_si128((const __m128i *)dst);
    _mm_storeu_si128((__m128i *)dst, _mm_adds_epu16(cur, v16));
}

PXL_AVX_INLINE __m256i barrett_u_8x(__m256i d2_s, __m256i v_inv, __m256i v_r4sq, __m128i v_sh_m8) {
    const __m256i v_one64 = _mm256_set1_epi64x(1);
    const __m256i v_mask32 = _mm256_set1_epi64x(0xFFFFFFFFull);
    const __m256i v_256 = _mm256_set1_epi32(256);

    /* Even lanes (0, 2, 4, 6) */
    __m256i d2_e = _mm256_and_si256(d2_s, v_mask32);
    __m256i q_e = _mm256_srl_epi64(_mm256_mul_epu32(d2_e, v_inv), v_sh_m8);
    __m256i lhs_e = _mm256_mul_epu32(_mm256_add_epi64(q_e, v_one64), v_r4sq);
    __m256i rhs_e = _mm256_slli_epi64(d2_e, 8);
    __m256i corr_e = _mm256_cmpgt_epi64(_mm256_add_epi64(rhs_e, v_one64), lhs_e);
    q_e = _mm256_sub_epi64(q_e, corr_e);

    /* Odd lanes (1, 3, 5, 7) */
    __m256i d2_o = _mm256_srli_epi64(d2_s, 32);
    __m256i q_o = _mm256_srl_epi64(_mm256_mul_epu32(d2_o, v_inv), v_sh_m8);
    __m256i lhs_o = _mm256_mul_epu32(_mm256_add_epi64(q_o, v_one64), v_r4sq);
    __m256i rhs_o = _mm256_slli_epi64(d2_o, 8);
    __m256i corr_o = _mm256_cmpgt_epi64(_mm256_add_epi64(rhs_o, v_one64), lhs_o);
    q_o = _mm256_sub_epi64(q_o, corr_o);

    __m256i q = _mm256_blend_epi32(q_e, _mm256_slli_epi64(q_o, 32), 0xAA);
    return _mm256_sub_epi32(v_256, q);
}

PXL_AVX_INLINE __m256i falloff_8x(__m256i v_u, int falloff) {
    if (falloff == 2)
        return _mm256_srli_epi32(_mm256_mullo_epi32(v_u, v_u), 8);
    if (falloff == 1)
        return v_u;
    return _mm256_srli_epi32(_mm256_mullo_epi32(_mm256_srli_epi32(_mm256_mullo_epi32(v_u, v_u), 8), v_u), 8);
}

PXL_AVX_INLINE void hminmax_8i32(__m256i v, int32_t *out_min, int32_t *out_max) {
    __m128i lo = _mm256_castsi256_si128(v);
    __m128i hi = _mm256_extracti128_si256(v, 1);
    __m128i mn = _mm_min_epi32(lo, hi);
    __m128i mx = _mm_max_epi32(lo, hi);
    mn = _mm_min_epi32(mn, _mm_shuffle_epi32(mn, _MM_SHUFFLE(1, 0, 3, 2)));
    mx = _mm_max_epi32(mx, _mm_shuffle_epi32(mx, _MM_SHUFFLE(1, 0, 3, 2)));
    mn = _mm_min_epi32(mn, _mm_shuffle_epi32(mn, _MM_SHUFFLE(2, 3, 0, 1)));
    mx = _mm_max_epi32(mx, _mm_shuffle_epi32(mx, _MM_SHUFFLE(2, 3, 0, 1)));
    *out_min = _mm_cvtsi128_si32(mn);
    *out_max = _mm_cvtsi128_si32(mx);
}

/* Exact 8-wide Lz bucket lookup using full 8-lane min/max (safe when crossing light center!). */
PXL_AVX_INLINE __m256i lz_buckets_8x(__m256i v_d2, const int64_t *bk, int32_t *io_cur_lz,
                                     int32_t *out_min_lz, int32_t *out_max_lz) {
    int32_t d2_min, d2_max;
    int32_t cur_lz = *io_cur_lz;
    hminmax_8i32(v_d2, &d2_min, &d2_max);
    while (cur_lz < 256 && (int64_t)d2_min <= bk[cur_lz + 1])
        cur_lz++;
    while (cur_lz > 0 && (int64_t)d2_min > bk[cur_lz])
        cur_lz--;
    if ((int64_t)d2_max <= bk[cur_lz]) {
        *io_cur_lz = cur_lz;
        if (out_min_lz) *out_min_lz = cur_lz;
        if (out_max_lz) *out_max_lz = cur_lz;
        return _mm256_set1_epi32(cur_lz);
    }
    {
        int32_t d2_arr[8], lz_arr[8];
        int32_t mn = 256, mx = 0;
        int i;
        _mm256_storeu_si256((__m256i *)d2_arr, v_d2);
        for (i = 0; i < 8; i++) {
            int64_t d2i = (int64_t)d2_arr[i];
            while (cur_lz < 256 && d2i <= bk[cur_lz + 1])
                cur_lz++;
            while (cur_lz > 0 && d2i > bk[cur_lz])
                cur_lz--;
            lz_arr[i] = cur_lz;
            if (cur_lz < mn) mn = cur_lz;
            if (cur_lz > mx) mx = cur_lz;
        }
        *io_cur_lz = cur_lz;
        if (out_min_lz) *out_min_lz = mn;
        if (out_max_lz) *out_max_lz = mx;
        return _mm256_loadu_si256((const __m256i *)lz_arr);
    }
}

/* Exact floor(sqrt(v)) for 8 lanes with 0 <= v <= 0x7FFE0000 (so r <= 46339 and (r+1)^2 <= INT32_MAX). */
PXL_AVX_INLINE __m256i isqrt_8x_i32(__m256i v) {
    const __m256i v_one = _mm256_set1_epi32(1);
    const __m256i all_ones = _mm256_set1_epi32(-1);
    __m128i lo = _mm256_castsi256_si128(v);
    __m128i hi = _mm256_extracti128_si256(v, 1);
    __m128i r_lo = _mm256_cvttpd_epi32(_mm256_sqrt_pd(_mm256_cvtepi32_pd(lo)));
    __m128i r_hi = _mm256_cvttpd_epi32(_mm256_sqrt_pd(_mm256_cvtepi32_pd(hi)));
    __m256i r = _mm256_inserti128_si256(_mm256_castsi128_si256(r_lo), r_hi, 1);
    __m256i gt = _mm256_cmpgt_epi32(_mm256_mullo_epi32(r, r), v);
    r = _mm256_add_epi32(r, gt);
    __m256i rp1 = _mm256_add_epi32(r, v_one);
    __m256i le = _mm256_xor_si256(_mm256_cmpgt_epi32(_mm256_mullo_epi32(rp1, rp1), v), all_ones);
    r = _mm256_sub_epi32(r, le);
    return r;
}

PXL_AVX_INLINE uint32_t isqrt32_avx(uint32_t v) {
    uint64_t r = (uint32_t)_mm_cvtsd_f64(_mm_sqrt_sd(_mm_setzero_pd(), _mm_set_sd((double)v)));
    uint64_t v64 = v;
    while (r * r > v64) r--;
    while ((r + 1) * (r + 1) <= v64) r++;
    return (uint32_t)r;
}

PXL_AVX_INLINE uint64_t direction_rcp_avx(uint32_t d, const uint32_t *soft_rcp, const uint32_t *d3_rcp_hi) {
    if (d <= PXL_SOFT_RCP_MAX)
        return d == 1 ? (1ull << 36) : ((uint64_t)soft_rcp[d] << 4);
    if (d <= PXL_D3_RCP_MAX)
        return d3_rcp_hi[d - (PXL_SOFT_RCP_MAX + 1)];
    return 0;
}

PXL_AVX_INLINE int32_t direction_component_avx(int32_t a, uint32_t d, uint64_t rcp) {
    if (rcp) {
        uint32_t mag = (uint32_t)(a < 0 ? -a : a);
        int32_t q = (int32_t)((mag * rcp) >> 28);
        return a < 0 ? -q : q;
    }
    return (a * 256) / (int32_t)d;
}

/* Compute (mag * rcp32) >> shift for 8 unsigned 32-bit lanes, given pre-shifted rcp_o = rcp >> 32. */
PXL_AVX_INLINE __m256i mul_u32_rcp_8x(__m256i mag, __m256i rcp, __m256i rcp_o, const int sh) {
    __m256i pe = _mm256_srli_epi64(_mm256_mul_epu32(mag, rcp), sh);
    __m256i po = _mm256_slli_epi64(_mm256_srli_epi64(_mm256_mul_epu32(_mm256_srli_epi64(mag, 32), rcp_o), sh), 32);
    return _mm256_blend_epi32(pe, po, 0xAA);
}

/* Same when mag is uniform across all 8 lanes (saves one srli). */
PXL_AVX_INLINE __m256i mul_u32_rcp_uni_8x(__m256i mag_uni, __m256i rcp, __m256i rcp_o, const int sh) {
    __m256i pe = _mm256_srli_epi64(_mm256_mul_epu32(mag_uni, rcp), sh);
    __m256i po = _mm256_slli_epi64(_mm256_srli_epi64(_mm256_mul_epu32(mag_uni, rcp_o), sh), 32);
    return _mm256_blend_epi32(pe, po, 0xAA);
}

/* Exact (t / 255) for 0 <= t <= 65534: (t + 1 + (t >> 8)) >> 8 */
PXL_AVX_INLINE __m256i div255_8x(__m256i t) {
    const __m256i v_one = _mm256_set1_epi32(1);
    return _mm256_srli_epi32(_mm256_add_epi32(_mm256_add_epi32(t, v_one), _mm256_srli_epi32(t, 8)), 8);
}

PXL_AVX_INLINE int shade_point_flat_nospec_core(const PxlLight *lt, int lx0, int lx1, int64_t dy2,
                                                uint64_t r4_inv, int r4_shift, const int64_t *bk,
                                                const uint32_t *arow, const uint8_t *sh_row,
                                                uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                                const int has_sh, const int falloff, int32_t *io_cur_lz) {
    int n = lx1 - lx0 + 1;
    int n8;
    int64_t r4_sq = lt->r4_sq;
    int64_t dx0, dx_last;
    if (n < 8)
        return 0;
    n8 = n & ~7;
    if (r4_sq <= 0 || r4_sq > 0x3FFFFFFFll || r4_shift < 8 || r4_inv > 0xFFFFFFFFull || dy2 > 0x3FFFFFFFll)
        return 0;
    dx0 = (int64_t)lt->x4 - ((int64_t)lx0 * 16 + 8);
    dx_last = dx0 - (int64_t)(n8 - 1) * 16;
    if (i64_abs(dx0) > 32767 || i64_abs(dx_last) > 32767)
        return 0;

    {
        const __m256i zero = _mm256_setzero_si256();
        const __m256i all_ones = _mm256_set1_epi32(-1);
        const __m256i v_127 = _mm256_set1_epi32(127);
        const __m256i v_128 = _mm256_set1_epi32(128);
        const __m256i v_dy2 = _mm256_set1_epi32((int32_t)dy2);
        const __m256i v_r4sq = _mm256_set1_epi32((int32_t)r4_sq);
        const __m256i v_inv = _mm256_set1_epi32((int32_t)r4_inv);
        const __m128i v_sh_m8 = _mm_cvtsi32_si128(r4_shift - 8);
        const __m256i v_cr = _mm256_set1_epi32((int32_t)lt->cr);
        const __m256i v_cg = _mm256_set1_epi32((int32_t)lt->cg);
        const __m256i v_cb = _mm256_set1_epi32((int32_t)lt->cb);
        const __m256i v_step = _mm256_set1_epi32(128);
        __m256i v_dx = _mm256_sub_epi32(_mm256_set1_epi32((int32_t)dx0),
                                        _mm256_setr_epi32(0, 16, 32, 48, 64, 80, 96, 112));
        int32_t cur_lz = *io_cur_lz;
        int x, x_stop = lx0 + n8;

        for (x = lx0; x < x_stop; x += 8, v_dx = _mm256_sub_epi32(v_dx, v_step)) {
            __m256i v_vis = zero;
            __m256i v_alb, m_act;
            if (has_sh) {
                uint64_t sh8;
                memcpy(&sh8, sh_row + x, 8);
                if (sh8 == 0)
                    continue;
                v_vis = _mm256_cvtepu8_epi32(_mm_cvtsi64_si128((int64_t)sh8));
            }
            v_alb = _mm256_loadu_si256((const __m256i *)(arow + x));
            m_act = _mm256_xor_si256(_mm256_cmpeq_epi32(v_alb, zero), all_ones);
            if (has_sh)
                m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_vis, zero));
            if (_mm256_movemask_epi8(m_act) == 0)
                continue;

            {
                __m256i v_d2 = _mm256_add_epi32(_mm256_mullo_epi32(v_dx, v_dx), v_dy2);
                m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_r4sq, v_d2));
                if (_mm256_movemask_epi8(m_act) == 0)
                    continue;
                {
                    __m256i d2_s = _mm256_and_si256(v_d2, m_act);
                    __m256i v_u = barrett_u_8x(d2_s, v_inv, v_r4sq, v_sh_m8);
                    __m256i v_att = falloff_8x(v_u, falloff);
                    m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_att, zero));
                    if (_mm256_movemask_epi8(m_act) == 0)
                        continue;
                    {
                        __m256i v_lz = lz_buckets_8x(v_d2, bk, &cur_lz, NULL, NULL);
                        __m256i v_an = _mm256_srli_epi32(_mm256_mullo_epi32(v_att, v_lz), 8);
                        __m256i v_w8;
                        if (has_sh)
                            v_w8 = div255_8x(_mm256_add_epi32(_mm256_mullo_epi32(v_an, v_vis), v_127));
                        else
                            v_w8 = v_an;
                        v_w8 = _mm256_and_si256(v_w8, m_act);
                        if (_mm256_movemask_epi8(_mm256_cmpgt_epi32(v_w8, zero)) == 0)
                            continue;
                        sat_add_8u16(dr_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cr, v_w8), v_128), 8));
                        sat_add_8u16(dg_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cg, v_w8), v_128), 8));
                        sat_add_8u16(db_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cb, v_w8), v_128), 8));
                    }
                }
            }
        }
        *io_cur_lz = cur_lz;
    }
    return n8;
}

int pxl_shade_point_flat_nospec_avx2(const PxlLight *lt, int lx0, int lx1, int64_t dy2,
                                     uint64_t r4_inv, int r4_shift, const int64_t *bk,
                                     const uint32_t *arow, const uint8_t *sh_row,
                                     uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                     int has_sh, int falloff, int32_t *io_cur_lz) {
    if (falloff == 2) {
        if (has_sh)
            return shade_point_flat_nospec_core(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                arow, sh_row, dr_row, dg_row, db_row, 1, 2, io_cur_lz);
        return shade_point_flat_nospec_core(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                            arow, sh_row, dr_row, dg_row, db_row, 0, 2, io_cur_lz);
    }
    if (falloff == 1) {
        if (has_sh)
            return shade_point_flat_nospec_core(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                arow, sh_row, dr_row, dg_row, db_row, 1, 1, io_cur_lz);
        return shade_point_flat_nospec_core(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                            arow, sh_row, dr_row, dg_row, db_row, 0, 1, io_cur_lz);
    }
    if (has_sh)
        return shade_point_flat_nospec_core(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                            arow, sh_row, dr_row, dg_row, db_row, 1, 3, io_cur_lz);
    return shade_point_flat_nospec_core(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                        arow, sh_row, dr_row, dg_row, db_row, 0, 3, io_cur_lz);
}

/* Exact scalar specular finish for a single passing lane (bit-exact with px_light.c shade_point_row). */
PXL_AVX_INLINE void apply_point_spec_lane(const PxlLitGroup *lg, const PxlLight *lt,
                                          const PxlSpecTables *st, int has_sh,
                                          uint32_t nw, int32_t Lx, int32_t Ly, int32_t Lz,
                                          uint32_t att, uint32_t vis,
                                          uint16_t *sr_dst, uint16_t *sg_dst, uint16_t *sb_dst) {
    uint8_t mid = (uint8_t)(nw >> 24);
    uint8_t spec_str = lg->mats[mid].spec_str;
    if (spec_str == 0)
        return;
    {
        int nx = (int)(int8_t)(nw & 0xFFu);
        int ny = (int)(int8_t)((nw >> 8) & 0xFFu);
        int nz = (int)((nw >> 16) & 0xFFu);
        uint8_t tier = lg->mats[mid].spec_tier;
        int32_t hz = Lz + 256;
        int nh = nx * Lx + ny * Ly + nz * hz;
        if (st->spec_flat_fast[tier] && nx == 0 && ny == 0 && nz == 127 && (uint32_t)Lz <= 256u
            && (uint32_t)(Lx * Lx + Ly * Ly + hz * hz) >= st->spec_thr[tier][Lz])
            return;
        if (nh > 0 && (int64_t)nh * 255 >= (int64_t)st->spec_min_idx[tier] * 127 * hz) {
            uint32_t hlen = isqrt32_avx((uint32_t)(Lx * Lx + Ly * Ly + hz * hz));
            int idx;
            uint32_t spv;
            if (hlen == 0) {
                idx = 0;
            } else if (nh >= 127 * (int)hlen) {
                idx = 255;
            } else if (hlen <= PXL_SPEC_HLEN_MAX) {
                idx = (int)((((uint64_t)(uint32_t)nh * 255u) * st->spec_rcp[hlen]) >> 41);
            } else {
                idx = (nh * 255) / (127 * (int)hlen);
                if (idx > 255) idx = 255;
            }
            spv = st->spec_lut[tier][idx];
            if (spv > 0) {
                uint32_t sw = (((spv * spec_str) >> 7) * att) >> 8;
                if (has_sh)
                    sw = sw * vis / 255u;
                *sr_dst = sat_add16_s(*sr_dst, ((uint32_t)lt->cr * sw + 128u) >> 8);
                *sg_dst = sat_add16_s(*sg_dst, ((uint32_t)lt->cg * sw + 128u) >> 8);
                *sb_dst = sat_add16_s(*sb_dst, ((uint32_t)lt->cb * sw + 128u) >> 8);
            }
        }
    }
}

PXL_AVX_INLINE int shade_point_norm_core(const PxlLitGroup *lg, const PxlLight *lt,
                                         int lx0, int lx1, int64_t dy, int64_t dy2, int64_t lz2,
                                         uint64_t r4_inv, int r4_shift,
                                         const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                                         uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                         uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                                         const uint32_t *soft_rcp, const uint32_t *d3_rcp_hi,
                                         const PxlSpecTables *spec_tbl, int min_spec_idx_lo,
                                         const int has_sh, const int has_spec) {
    int n = lx1 - lx0 + 1;
    int n8;
    int64_t r4_sq = lt->r4_sq;
    int64_t dx0, dx_last;
    if (n < 8)
        return 0;
    n8 = n & ~7;
    if (r4_sq <= 0 || r4_sq > 0x3FFFFFFFll || r4_shift < 8 || r4_inv > 0xFFFFFFFFull)
        return 0;
    if (dy2 > 0x3FFFFFFFll || lz2 < 1 || lz2 > 0x3FF00000ll || r4_sq + lz2 > 0x7FFE0000ll)
        return 0;
    if (lt->z4 < 1 || lt->z4 > 32751 || i64_abs(dy) > 32767)
        return 0;
    dx0 = (int64_t)lt->x4 - ((int64_t)lx0 * 16 + 8);
    dx_last = dx0 - (int64_t)(n8 - 1) * 16;
    if (i64_abs(dx0) > 32767 || i64_abs(dx_last) > 32767)
        return 0;

    {
        const int falloff = lt->falloff;
        const int dy_neg = dy < 0;
        const int32_t abs_dy = (int32_t)(dy_neg ? -dy : dy);
        const int32_t z4 = lt->z4;
        const __m256i zero = _mm256_setzero_si256();
        const __m256i all_ones = _mm256_set1_epi32(-1);
        const __m256i v_1 = _mm256_set1_epi32(1);
        const __m256i v_2 = _mm256_set1_epi32(2);
        const __m256i v_63 = _mm256_set1_epi32(63);
        const __m256i v_127 = _mm256_set1_epi32(127);
        const __m256i v_128 = _mm256_set1_epi32(128);
        const __m256i v_255 = _mm256_set1_epi32(255);
        const __m256i v_256 = _mm256_set1_epi32(256);
        const __m256i v_4096 = _mm256_set1_epi32(PXL_SOFT_RCP_MAX);
        const __m256i v_4097 = _mm256_set1_epi32(PXL_SOFT_RCP_MAX + 1);
        const __m256i v_16385 = _mm256_set1_epi32(PXL_D3_RCP_MAX + 1);
        const __m256i v_32512 = _mm256_set1_epi32(32512);
        const __m256i v_33027 = _mm256_set1_epi32(33027);
        const __m256i v_dy2 = _mm256_set1_epi32((int32_t)dy2);
        const __m256i v_lz2 = _mm256_set1_epi32((int32_t)lz2);
        const __m256i v_r4sq = _mm256_set1_epi32((int32_t)r4_sq);
        const __m256i v_inv = _mm256_set1_epi32((int32_t)r4_inv);
        const __m128i v_sh_m8 = _mm_cvtsi32_si128(r4_shift - 8);
        const __m256i v_abs_dy = _mm256_set1_epi32(abs_dy);
        const __m256i v_z4 = _mm256_set1_epi32(z4);
        const __m256i v_cr = _mm256_set1_epi32((int32_t)lt->cr);
        const __m256i v_cg = _mm256_set1_epi32((int32_t)lt->cg);
        const __m256i v_cb = _mm256_set1_epi32((int32_t)lt->cb);
        const __m256i v_min_idx_127 = _mm256_set1_epi32(min_spec_idx_lo * 127);
        __m256i v_dx = _mm256_sub_epi32(_mm256_set1_epi32((int32_t)dx0),
                                        _mm256_setr_epi32(0, 16, 32, 48, 64, 80, 96, 112));
        int x, x_stop = lx0 + n8;

        for (x = lx0; x < x_stop; x += 8, v_dx = _mm256_sub_epi32(v_dx, v_128)) {
            __m256i v_vis = zero;
            __m256i v_alb, m_act;
            if (has_sh) {
                uint64_t sh8;
                memcpy(&sh8, sh_row + x, 8);
                if (sh8 == 0)
                    continue;
                v_vis = _mm256_cvtepu8_epi32(_mm_cvtsi64_si128((int64_t)sh8));
            }
            v_alb = _mm256_loadu_si256((const __m256i *)(arow + x));
            m_act = _mm256_xor_si256(_mm256_cmpeq_epi32(v_alb, zero), all_ones);
            if (has_sh)
                m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_vis, zero));
            if (_mm256_movemask_epi8(m_act) == 0)
                continue;

            {
                __m256i v_d2 = _mm256_add_epi32(_mm256_mullo_epi32(v_dx, v_dx), v_dy2);
                m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_r4sq, v_d2));
                if (_mm256_movemask_epi8(m_act) == 0)
                    continue;

                {
                    __m256i d2_s = _mm256_and_si256(v_d2, m_act);
                    __m256i v_u = barrett_u_8x(d2_s, v_inv, v_r4sq, v_sh_m8);
                    __m256i v_att = falloff_8x(v_u, falloff);
                    m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_att, zero));
                    if (_mm256_movemask_epi8(m_act) == 0)
                        continue;

                    {
                        __m256i v_d3 = isqrt_8x_i32(_mm256_add_epi32(d2_s, v_lz2));
                        __m256i d3_s = _mm256_blendv_epi8(v_2, v_d3, m_act);
                        __m256i v_Lx, v_Ly, v_Lz;

                        __m256i m_lo = _mm256_and_si256(_mm256_cmpgt_epi32(d3_s, v_1),
                                                        _mm256_cmpgt_epi32(v_4097, d3_s));
                        if (_mm256_movemask_epi8(m_lo) == -1) {
                            __m256i rcp = _mm256_i32gather_epi32((const int *)soft_rcp, d3_s, 4);
                            __m256i rcp_o = _mm256_srli_epi64(rcp, 32);
                            __m256i qx = mul_u32_rcp_8x(_mm256_abs_epi32(v_dx), rcp, rcp_o, 24);
                            __m256i qy = mul_u32_rcp_uni_8x(v_abs_dy, rcp, rcp_o, 24);
                            v_Lx = _mm256_sign_epi32(qx, v_dx);
                            v_Ly = dy_neg ? _mm256_sub_epi32(zero, qy) : qy;
                            v_Lz = mul_u32_rcp_uni_8x(v_z4, rcp, rcp_o, 24);
                        } else {
                            __m256i m_hi = _mm256_and_si256(_mm256_cmpgt_epi32(d3_s, v_4096),
                                                            _mm256_cmpgt_epi32(v_16385, d3_s));
                            if (_mm256_movemask_epi8(m_hi) == -1) {
                                __m256i rcp = _mm256_i32gather_epi32((const int *)d3_rcp_hi,
                                                                     _mm256_sub_epi32(d3_s, v_4097), 4);
                                __m256i rcp_o = _mm256_srli_epi64(rcp, 32);
                                __m256i qx = mul_u32_rcp_8x(_mm256_abs_epi32(v_dx), rcp, rcp_o, 28);
                                __m256i qy = mul_u32_rcp_uni_8x(v_abs_dy, rcp, rcp_o, 28);
                                v_Lx = _mm256_sign_epi32(qx, v_dx);
                                v_Ly = dy_neg ? _mm256_sub_epi32(zero, qy) : qy;
                                v_Lz = mul_u32_rcp_uni_8x(v_z4, rcp, rcp_o, 28);
                            } else {
                                int32_t dx_a[8], d3_a[8], lx_a[8], ly_a[8], lz_a[8];
                                int i;
                                _mm256_storeu_si256((__m256i *)dx_a, v_dx);
                                _mm256_storeu_si256((__m256i *)d3_a, d3_s);
                                for (i = 0; i < 8; i++) {
                                    uint32_t d3i = (uint32_t)d3_a[i];
                                    uint64_t rcp = direction_rcp_avx(d3i, soft_rcp, d3_rcp_hi);
                                    lx_a[i] = direction_component_avx(dx_a[i], d3i, rcp);
                                    ly_a[i] = direction_component_avx((int32_t)dy, d3i, rcp);
                                    lz_a[i] = rcp ? (int32_t)(((uint64_t)z4 * rcp) >> 28) : (z4 * 256) / (int32_t)d3i;
                                }
                                v_Lx = _mm256_loadu_si256((const __m256i *)lx_a);
                                v_Ly = _mm256_loadu_si256((const __m256i *)ly_a);
                                v_Lz = _mm256_loadu_si256((const __m256i *)lz_a);
                            }
                        }

                        {
                            __m256i v_nw = _mm256_loadu_si256((const __m256i *)(nrow + x));
                            __m256i v_nx = _mm256_srai_epi32(_mm256_slli_epi32(v_nw, 24), 24);
                            __m256i v_ny = _mm256_srai_epi32(_mm256_slli_epi32(v_nw, 16), 24);
                            __m256i v_nz = _mm256_and_si256(_mm256_srli_epi32(v_nw, 16), v_255);
                            __m256i v_dot = _mm256_add_epi32(
                                _mm256_add_epi32(_mm256_mullo_epi32(v_nx, v_Lx), _mm256_mullo_epi32(v_ny, v_Ly)),
                                _mm256_mullo_epi32(v_nz, v_Lz));
                            m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_dot, zero));
                            if (_mm256_movemask_epi8(m_act) == 0)
                                continue;

                            {
                                __m256i v_dc = _mm256_min_epi32(_mm256_add_epi32(_mm256_max_epi32(v_dot, zero), v_63),
                                                                v_32512);
                                __m256i v_ndotl = _mm256_srli_epi32(_mm256_mullo_epi32(v_dc, v_33027), 22);
                                __m256i v_an = _mm256_srli_epi32(_mm256_mullo_epi32(v_att, v_ndotl), 8);
                                __m256i v_w8;
                                if (has_sh)
                                    v_w8 = div255_8x(_mm256_add_epi32(_mm256_mullo_epi32(v_an, v_vis), v_127));
                                else
                                    v_w8 = v_an;
                                v_w8 = _mm256_and_si256(v_w8, m_act);
                                {
                                    __m256i m_lit = _mm256_cmpgt_epi32(v_w8, zero);
                                    if (_mm256_movemask_epi8(m_lit) == 0)
                                        continue;

                                    sat_add_8u16(dr_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cr, v_w8), v_128), 8));
                                    sat_add_8u16(dg_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cg, v_w8), v_128), 8));
                                    sat_add_8u16(db_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cb, v_w8), v_128), 8));

                                    if (has_spec) {
                                        __m256i v_hz = _mm256_add_epi32(v_Lz, v_256);
                                        __m256i v_nh = _mm256_add_epi32(v_dot, _mm256_slli_epi32(v_nz, 8));
                                        __m256i v_lhs = _mm256_mullo_epi32(v_nh, v_255);
                                        __m256i v_rhs = _mm256_mullo_epi32(v_hz, v_min_idx_127);
                                        __m256i m_sp = _mm256_and_si256(m_lit, _mm256_cmpgt_epi32(v_nh, zero));
                                        m_sp = _mm256_and_si256(m_sp, _mm256_xor_si256(_mm256_cmpgt_epi32(v_rhs, v_lhs), all_ones));
                                        {
                                            int sp_mask = _mm256_movemask_ps(_mm256_castsi256_ps(m_sp));
                                            if (sp_mask != 0) {
                                                int32_t lx_a[8], ly_a[8], lz_a[8], att_a[8], vis_a[8];
                                                _mm256_storeu_si256((__m256i *)lx_a, v_Lx);
                                                _mm256_storeu_si256((__m256i *)ly_a, v_Ly);
                                                _mm256_storeu_si256((__m256i *)lz_a, v_Lz);
                                                _mm256_storeu_si256((__m256i *)att_a, v_att);
                                                if (has_sh)
                                                    _mm256_storeu_si256((__m256i *)vis_a, v_vis);
                                                while (sp_mask != 0) {
                                                    int i = __builtin_ctz((unsigned)sp_mask);
                                                    sp_mask &= sp_mask - 1;
                                                    apply_point_spec_lane(lg, lt, spec_tbl, has_sh, nrow[x + i],
                                                                          lx_a[i], ly_a[i], lz_a[i],
                                                                          (uint32_t)att_a[i],
                                                                          has_sh ? (uint32_t)vis_a[i] : 255u,
                                                                          sr_row + x + i, sg_row + x + i, sb_row + x + i);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    return n8;
}

int pxl_shade_point_norm_avx2(const PxlLitGroup *lg, const PxlLight *lt,
                              int lx0, int lx1, int64_t dy, int64_t dy2, int64_t lz2,
                              uint64_t r4_inv, int r4_shift,
                              const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                              uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                              uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                              const uint32_t *soft_rcp, const uint32_t *d3_rcp_hi,
                              const PxlSpecTables *spec_tbl, int min_spec_idx_lo,
                              int has_sh, int has_spec) {
    if (has_sh) {
        if (has_spec)
            return shade_point_norm_core(lg, lt, lx0, lx1, dy, dy2, lz2, r4_inv, r4_shift,
                                         arow, nrow, sh_row, dr_row, dg_row, db_row, sr_row, sg_row, sb_row,
                                         soft_rcp, d3_rcp_hi, spec_tbl, min_spec_idx_lo, 1, 1);
        return shade_point_norm_core(lg, lt, lx0, lx1, dy, dy2, lz2, r4_inv, r4_shift,
                                     arow, nrow, sh_row, dr_row, dg_row, db_row, sr_row, sg_row, sb_row,
                                     soft_rcp, d3_rcp_hi, spec_tbl, min_spec_idx_lo, 1, 0);
    }
    if (has_spec)
        return shade_point_norm_core(lg, lt, lx0, lx1, dy, dy2, lz2, r4_inv, r4_shift,
                                     arow, nrow, sh_row, dr_row, dg_row, db_row, sr_row, sg_row, sb_row,
                                     soft_rcp, d3_rcp_hi, spec_tbl, min_spec_idx_lo, 0, 1);
    return shade_point_norm_core(lg, lt, lx0, lx1, dy, dy2, lz2, r4_inv, r4_shift,
                                 arow, nrow, sh_row, dr_row, dg_row, db_row, sr_row, sg_row, sb_row,
                                 soft_rcp, d3_rcp_hi, spec_tbl, min_spec_idx_lo, 0, 0);
}

PXL_AVX_INLINE int shade_point_flat_spec_core(const PxlLitGroup *lg, const PxlLight *lt,
                                              int lx0, int lx1, int64_t dy, int64_t dy2, int64_t lz2,
                                              uint64_t r4_inv, int r4_shift, const int64_t *bk,
                                              const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                                              uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                              uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                                              const uint32_t *soft_rcp, const uint32_t *d3_rcp_hi,
                                              const PxlSpecTables *spec_tbl, int all_flat_min_lz,
                                              const int has_sh, int32_t *io_cur_lz) {
    int n = lx1 - lx0 + 1;
    int n8;
    int64_t r4_sq = lt->r4_sq;
    int64_t dx0, dx_last;
    if (n < 8)
        return 0;
    n8 = n & ~7;
    if (r4_sq <= 0 || r4_sq > 0x3FFFFFFFll || r4_shift < 8 || r4_inv > 0xFFFFFFFFull)
        return 0;
    if (dy2 > 0x3FFFFFFFll || lz2 < 1 || lz2 > 0x3FF00000ll || r4_sq + lz2 > 0x7FFE0000ll)
        return 0;
    if (i64_abs(dy) > 32767)
        return 0;
    dx0 = (int64_t)lt->x4 - ((int64_t)lx0 * 16 + 8);
    dx_last = dx0 - (int64_t)(n8 - 1) * 16;
    if (i64_abs(dx0) > 32767 || i64_abs(dx_last) > 32767)
        return 0;

    {
        const int falloff = lt->falloff;
        const __m256i zero = _mm256_setzero_si256();
        const __m256i all_ones = _mm256_set1_epi32(-1);
        const __m256i v_127 = _mm256_set1_epi32(127);
        const __m256i v_128 = _mm256_set1_epi32(128);
        const __m256i v_dy2 = _mm256_set1_epi32((int32_t)dy2);
        const __m256i v_r4sq = _mm256_set1_epi32((int32_t)r4_sq);
        const __m256i v_inv = _mm256_set1_epi32((int32_t)r4_inv);
        const __m128i v_sh_m8 = _mm_cvtsi32_si128(r4_shift - 8);
        const __m256i v_cr = _mm256_set1_epi32((int32_t)lt->cr);
        const __m256i v_cg = _mm256_set1_epi32((int32_t)lt->cg);
        const __m256i v_cb = _mm256_set1_epi32((int32_t)lt->cb);
        const __m256i v_mask24 = _mm256_set1_epi32(0x00FFFFFF);
        const __m256i v_flat_n = _mm256_set1_epi32(0x007F0000);
        __m256i v_dx = _mm256_sub_epi32(_mm256_set1_epi32((int32_t)dx0),
                                        _mm256_setr_epi32(0, 16, 32, 48, 64, 80, 96, 112));
        int32_t cur_lz = *io_cur_lz;
        int x, x_stop = lx0 + n8;

        for (x = lx0; x < x_stop; x += 8, v_dx = _mm256_sub_epi32(v_dx, v_128)) {
            __m256i v_vis = zero;
            __m256i v_alb, m_act;
            if (has_sh) {
                uint64_t sh8;
                memcpy(&sh8, sh_row + x, 8);
                if (sh8 == 0)
                    continue;
                v_vis = _mm256_cvtepu8_epi32(_mm_cvtsi64_si128((int64_t)sh8));
            }
            v_alb = _mm256_loadu_si256((const __m256i *)(arow + x));
            m_act = _mm256_xor_si256(_mm256_cmpeq_epi32(v_alb, zero), all_ones);
            if (has_sh)
                m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_vis, zero));
            if (_mm256_movemask_epi8(m_act) == 0)
                continue;

            {
                __m256i v_d2 = _mm256_add_epi32(_mm256_mullo_epi32(v_dx, v_dx), v_dy2);
                m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_r4sq, v_d2));
                if (_mm256_movemask_epi8(m_act) == 0)
                    continue;

                {
                    __m256i d2_s = _mm256_and_si256(v_d2, m_act);
                    __m256i v_u = barrett_u_8x(d2_s, v_inv, v_r4sq, v_sh_m8);
                    __m256i v_att = falloff_8x(v_u, falloff);
                    m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_att, zero));
                    if (_mm256_movemask_epi8(m_act) == 0)
                        continue;

                    {
                        int32_t mn_lz, mx_lz;
                        __m256i v_lz = lz_buckets_8x(v_d2, bk, &cur_lz, &mn_lz, &mx_lz);
                        __m256i v_an = _mm256_srli_epi32(_mm256_mullo_epi32(v_att, v_lz), 8);
                        __m256i v_w8;
                        if (has_sh)
                            v_w8 = div255_8x(_mm256_add_epi32(_mm256_mullo_epi32(v_an, v_vis), v_127));
                        else
                            v_w8 = v_an;
                        v_w8 = _mm256_and_si256(v_w8, m_act);
                        {
                            __m256i m_lit = _mm256_cmpgt_epi32(v_w8, zero);
                            int lit_mask = _mm256_movemask_ps(_mm256_castsi256_ps(m_lit));
                            if (lit_mask == 0)
                                continue;

                            sat_add_8u16(dr_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cr, v_w8), v_128), 8));
                            sat_add_8u16(dg_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cg, v_w8), v_128), 8));
                            sat_add_8u16(db_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cb, v_w8), v_128), 8));

                            /* Fast-skip specular when all 8 pixels are flat (0,0,127) and Lz is below all tiers' min_lz */
                            if (all_flat_min_lz > 0 && mn_lz >= 1 && mx_lz < all_flat_min_lz) {
                                __m256i v_nw = _mm256_loadu_si256((const __m256i *)(nrow + x));
                                if (_mm256_movemask_epi8(_mm256_cmpeq_epi32(_mm256_and_si256(v_nw, v_mask24), v_flat_n)) == -1)
                                    continue;
                            }
                            {
                                int32_t dx_a[8], d2_a[8], lz_a[8], att_a[8], vis_a[8];
                                _mm256_storeu_si256((__m256i *)dx_a, v_dx);
                                _mm256_storeu_si256((__m256i *)d2_a, v_d2);
                                _mm256_storeu_si256((__m256i *)lz_a, v_lz);
                                _mm256_storeu_si256((__m256i *)att_a, v_att);
                                if (has_sh)
                                    _mm256_storeu_si256((__m256i *)vis_a, v_vis);
                                while (lit_mask != 0) {
                                    int i = __builtin_ctz((unsigned)lit_mask);
                                    uint32_t nw = nrow[x + i];
                                    uint8_t mid = (uint8_t)(nw >> 24);
                                    uint8_t spec_str = lg->mats[mid].spec_str;
                                    lit_mask &= lit_mask - 1;
                                    if (spec_str == 0)
                                        continue;
                                    {
                                        uint8_t tier = lg->mats[mid].spec_tier;
                                        int32_t Lz = lz_a[i];
                                        if (spec_tbl->spec_flat_fast[tier] && (nw & 0x00FFFFFFu) == 0x007F0000u
                                            && (uint32_t)(Lz - 1) < 256u && Lz < spec_tbl->spec_min_lz[tier])
                                            continue;
                                        {
                                            uint32_t d3 = isqrt32_avx((uint32_t)(d2_a[i] + (int32_t)lz2));
                                            uint64_t rcp = direction_rcp_avx(d3, soft_rcp, d3_rcp_hi);
                                            int32_t Lx = direction_component_avx(dx_a[i], d3, rcp);
                                            int32_t Ly = direction_component_avx((int32_t)dy, d3, rcp);
                                            apply_point_spec_lane(lg, lt, spec_tbl, has_sh, nw, Lx, Ly, Lz,
                                                                  (uint32_t)att_a[i],
                                                                  has_sh ? (uint32_t)vis_a[i] : 255u,
                                                                  sr_row + x + i, sg_row + x + i, sb_row + x + i);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        *io_cur_lz = cur_lz;
    }
    return n8;
}

int pxl_shade_point_flat_spec_avx2(const PxlLitGroup *lg, const PxlLight *lt,
                                   int lx0, int lx1, int64_t dy, int64_t dy2, int64_t lz2,
                                   uint64_t r4_inv, int r4_shift, const int64_t *bk,
                                   const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                                   uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                   uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                                   const uint32_t *soft_rcp, const uint32_t *d3_rcp_hi,
                                   const PxlSpecTables *spec_tbl, int all_flat_min_lz,
                                   int has_sh, int32_t *io_cur_lz) {
    if (has_sh)
        return shade_point_flat_spec_core(lg, lt, lx0, lx1, dy, dy2, lz2, r4_inv, r4_shift, bk,
                                          arow, nrow, sh_row, dr_row, dg_row, db_row, sr_row, sg_row, sb_row,
                                          soft_rcp, d3_rcp_hi, spec_tbl, all_flat_min_lz, 1, io_cur_lz);
    return shade_point_flat_spec_core(lg, lt, lx0, lx1, dy, dy2, lz2, r4_inv, r4_shift, bk,
                                      arow, nrow, sh_row, dr_row, dg_row, db_row, sr_row, sg_row, sb_row,
                                      soft_rcp, d3_rcp_hi, spec_tbl, all_flat_min_lz, 0, io_cur_lz);
}

PXL_AVX_INLINE int shade_dir_core(const PxlLitGroup *lg, const PxlLight *lt, int lx0, int lx1,
                                  const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                                  uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                  uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                                  const PxlSpecTables *spec_tbl, int min_spec_idx_lo,
                                  const int has_sh, const int has_norm, const int has_spec) {
    int n = lx1 - lx0 + 1;
    int n8;
    if (n < 8)
        return 0;
    if (!has_norm && lt->dlz8 <= 0)
        return n;
    n8 = n & ~7;

    {
        const __m256i zero = _mm256_setzero_si256();
        const __m256i all_ones = _mm256_set1_epi32(-1);
        const __m256i v_63 = _mm256_set1_epi32(63);
        const __m256i v_127 = _mm256_set1_epi32(127);
        const __m256i v_128 = _mm256_set1_epi32(128);
        const __m256i v_255 = _mm256_set1_epi32(255);
        const __m256i v_32512 = _mm256_set1_epi32(32512);
        const __m256i v_33027 = _mm256_set1_epi32(33027);
        const __m256i v_dLx = _mm256_set1_epi32(lt->dlx8);
        const __m256i v_dLy = _mm256_set1_epi32(lt->dly8);
        const __m256i v_dLz = _mm256_set1_epi32(lt->dlz8);
        const __m256i v_dHx = _mm256_set1_epi32(lt->dhx8);
        const __m256i v_dHy = _mm256_set1_epi32(lt->dhy8);
        const __m256i v_dHz = _mm256_set1_epi32(lt->dhz8);
        const __m256i v_cr = _mm256_set1_epi32((int32_t)lt->cr);
        const __m256i v_cg = _mm256_set1_epi32((int32_t)lt->cg);
        const __m256i v_cb = _mm256_set1_epi32((int32_t)lt->cb);
        const __m256i v_nh_thr = _mm256_set1_epi32(min_spec_idx_lo * (127 * 256));
        int x, x_stop = lx0 + n8;

        for (x = lx0; x < x_stop; x += 8) {
            __m256i v_vis = zero;
            __m256i v_alb, m_act;
            if (has_sh) {
                uint64_t sh8;
                memcpy(&sh8, sh_row + x, 8);
                if (sh8 == 0)
                    continue;
                v_vis = _mm256_cvtepu8_epi32(_mm_cvtsi64_si128((int64_t)sh8));
            }
            v_alb = _mm256_loadu_si256((const __m256i *)(arow + x));
            m_act = _mm256_xor_si256(_mm256_cmpeq_epi32(v_alb, zero), all_ones);
            if (has_sh)
                m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_vis, zero));
            if (_mm256_movemask_epi8(m_act) == 0)
                continue;

            {
                __m256i v_nw = zero, v_nx = zero, v_ny = zero, v_nz = zero;
                __m256i v_ndotl;
                if (has_norm || has_spec) {
                    v_nw = _mm256_loadu_si256((const __m256i *)(nrow + x));
                    v_nx = _mm256_srai_epi32(_mm256_slli_epi32(v_nw, 24), 24);
                    v_ny = _mm256_srai_epi32(_mm256_slli_epi32(v_nw, 16), 24);
                    v_nz = _mm256_and_si256(_mm256_srli_epi32(v_nw, 16), v_255);
                }
                if (has_norm) {
                    __m256i v_dot = _mm256_add_epi32(
                        _mm256_add_epi32(_mm256_mullo_epi32(v_nx, v_dLx), _mm256_mullo_epi32(v_ny, v_dLy)),
                        _mm256_mullo_epi32(v_nz, v_dLz));
                    m_act = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_dot, zero));
                    if (_mm256_movemask_epi8(m_act) == 0)
                        continue;
                    {
                        __m256i v_dc = _mm256_min_epi32(_mm256_add_epi32(_mm256_max_epi32(v_dot, zero), v_63), v_32512);
                        v_ndotl = _mm256_srli_epi32(_mm256_mullo_epi32(v_dc, v_33027), 22);
                    }
                } else {
                    v_ndotl = v_dLz;
                }
                {
                    __m256i v_w8 = has_sh ? div255_8x(_mm256_add_epi32(_mm256_mullo_epi32(v_ndotl, v_vis), v_127))
                                          : v_ndotl;
                    v_w8 = _mm256_and_si256(v_w8, m_act);
                    sat_add_8u16(dr_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cr, v_w8), v_128), 8));
                    sat_add_8u16(dg_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cg, v_w8), v_128), 8));
                    sat_add_8u16(db_row + x, _mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(v_cb, v_w8), v_128), 8));
                }
                if (has_spec) {
                    __m256i v_nh = _mm256_add_epi32(
                        _mm256_add_epi32(_mm256_mullo_epi32(v_nx, v_dHx), _mm256_mullo_epi32(v_ny, v_dHy)),
                        _mm256_mullo_epi32(v_nz, v_dHz));
                    __m256i v_lhs = _mm256_mullo_epi32(v_nh, v_255);
                    __m256i m_sp = _mm256_and_si256(m_act, _mm256_cmpgt_epi32(v_nh, zero));
                    m_sp = _mm256_and_si256(m_sp, _mm256_xor_si256(_mm256_cmpgt_epi32(v_nh_thr, v_lhs), all_ones));
                    {
                        int sp_mask = _mm256_movemask_ps(_mm256_castsi256_ps(m_sp));
                        if (sp_mask != 0) {
                            int32_t nh_a[8], vis_a[8];
                            _mm256_storeu_si256((__m256i *)nh_a, v_nh);
                            if (has_sh)
                                _mm256_storeu_si256((__m256i *)vis_a, v_vis);
                            while (sp_mask != 0) {
                                int i = __builtin_ctz((unsigned)sp_mask);
                                uint8_t mid = (uint8_t)(nrow[x + i] >> 24);
                                uint8_t spec_str = lg->mats[mid].spec_str;
                                sp_mask &= sp_mask - 1;
                                if (spec_str > 0) {
                                    int idx = (nh_a[i] * 255) / (127 * 256);
                                    uint32_t spv;
                                    if (idx > 255) idx = 255;
                                    spv = spec_tbl->spec_lut[lg->mats[mid].spec_tier][idx];
                                    if (spv > 0) {
                                        uint32_t vis = has_sh ? (uint32_t)vis_a[i] : 255u;
                                        uint32_t sw = (spv * spec_str * vis) >> 15;
                                        sr_row[x + i] = sat_add16_s(sr_row[x + i], ((uint32_t)lt->cr * sw + 128u) >> 8);
                                        sg_row[x + i] = sat_add16_s(sg_row[x + i], ((uint32_t)lt->cg * sw + 128u) >> 8);
                                        sb_row[x + i] = sat_add16_s(sb_row[x + i], ((uint32_t)lt->cb * sw + 128u) >> 8);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    return n8;
}

int pxl_shade_dir_avx2(const PxlLitGroup *lg, const PxlLight *lt, int lx0, int lx1,
                       const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                       uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                       uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                       const PxlSpecTables *spec_tbl, int min_spec_idx_lo,
                       int has_sh, int has_norm, int has_spec) {
    if (has_norm) {
        if (has_sh) {
            if (has_spec)
                return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                                      sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 1, 1, 1);
            return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                                  sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 1, 1, 0);
        }
        if (has_spec)
            return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                                  sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 0, 1, 1);
        return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                              sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 0, 1, 0);
    }
    if (has_sh) {
        if (has_spec)
            return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                                  sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 1, 0, 1);
        return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                              sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 1, 0, 0);
    }
    if (has_spec)
        return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                              sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 0, 0, 1);
    return shade_dir_core(lg, lt, lx0, lx1, arow, nrow, sh_row, dr_row, dg_row, db_row,
                          sr_row, sg_row, sb_row, spec_tbl, min_spec_idx_lo, 0, 0, 0);
}

PXL_AVX_INLINE int combine_row_core(int rx0, int rx1, uint32_t *arow, const uint32_t *erow,
                                    const uint16_t *dr_row, const uint16_t *dg_row, const uint16_t *db_row,
                                    const uint16_t *sr_row, const uint16_t *sg_row, const uint16_t *sb_row,
                                    const int has_spec, const int has_em) {
    int n = rx1 - rx0 + 1;
    int n8;
    if (n < 8)
        return 0;
    n8 = n & ~7;
    {
        const __m256i zero = _mm256_setzero_si256();
        const __m256i all_ones = _mm256_set1_epi32(-1);
        const __m256i v_128 = _mm256_set1_epi32(128);
        const __m256i v_255 = _mm256_set1_epi32(255);
        int x, x_stop = rx0 + n8;
        for (x = rx0; x < x_stop; x += 8) {
            __m256i v_alb = _mm256_loadu_si256((const __m256i *)(arow + x));
            __m256i v_a = _mm256_srli_epi32(v_alb, 24);
            __m256i v_em = has_em ? _mm256_loadu_si256((const __m256i *)(erow + x)) : zero;
            __m256i m_act = _mm256_xor_si256(_mm256_cmpeq_epi32(_mm256_or_si256(v_a, v_em), zero), all_ones);
            if (_mm256_movemask_epi8(m_act) == 0)
                continue;
            {
                __m256i pr = _mm256_and_si256(_mm256_srli_epi32(v_alb, 16), v_255);
                __m256i pg = _mm256_and_si256(_mm256_srli_epi32(v_alb, 8), v_255);
                __m256i pb = _mm256_and_si256(v_alb, v_255);
                __m256i dr = _mm256_cvtepu16_epi32(_mm_loadu_si128((const __m128i *)(dr_row + x)));
                __m256i dg = _mm256_cvtepu16_epi32(_mm_loadu_si128((const __m128i *)(dg_row + x)));
                __m256i db = _mm256_cvtepu16_epi32(_mm_loadu_si128((const __m128i *)(db_row + x)));
                __m256i lr = _mm256_min_epi32(_mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(pr, dr), v_128), 8), v_a);
                __m256i lgc = _mm256_min_epi32(_mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(pg, dg), v_128), 8), v_a);
                __m256i lb = _mm256_min_epi32(_mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(pb, db), v_128), 8), v_a);
                if (has_spec) {
                    __m256i m_a = _mm256_cmpgt_epi32(v_a, zero);
                    __m256i sr = _mm256_cvtepu16_epi32(_mm_loadu_si128((const __m128i *)(sr_row + x)));
                    __m256i sg = _mm256_cvtepu16_epi32(_mm_loadu_si128((const __m128i *)(sg_row + x)));
                    __m256i sb = _mm256_cvtepu16_epi32(_mm_loadu_si128((const __m128i *)(sb_row + x)));
                    lr = _mm256_add_epi32(lr, _mm256_and_si256(_mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(sr, v_a), v_128), 8), m_a));
                    lgc = _mm256_add_epi32(lgc, _mm256_and_si256(_mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(sg, v_a), v_128), 8), m_a));
                    lb = _mm256_add_epi32(lb, _mm256_and_si256(_mm256_srli_epi32(_mm256_add_epi32(_mm256_mullo_epi32(sb, v_a), v_128), 8), m_a));
                }
                if (has_em) {
                    __m256i ea = _mm256_srli_epi32(v_em, 24);
                    __m256i er = _mm256_and_si256(_mm256_srli_epi32(v_em, 16), v_255);
                    __m256i eg = _mm256_and_si256(_mm256_srli_epi32(v_em, 8), v_255);
                    __m256i eb = _mm256_and_si256(v_em, v_255);
                    v_a = _mm256_min_epi32(_mm256_add_epi32(v_a, ea), v_255);
                    lr = _mm256_add_epi32(lr, er);
                    lgc = _mm256_add_epi32(lgc, eg);
                    lb = _mm256_add_epi32(lb, eb);
                }
                lr = _mm256_min_epi32(lr, v_255);
                lgc = _mm256_min_epi32(lgc, v_255);
                lb = _mm256_min_epi32(lb, v_255);
                {
                    __m256i out = _mm256_or_si256(
                        _mm256_or_si256(_mm256_slli_epi32(v_a, 24), _mm256_slli_epi32(lr, 16)),
                        _mm256_or_si256(_mm256_slli_epi32(lgc, 8), lb));
                    out = _mm256_blendv_epi8(v_alb, out, m_act);
                    _mm256_storeu_si256((__m256i *)(arow + x), out);
                }
            }
        }
    }
    return n8;
}

int pxl_combine_row_avx2(int rx0, int rx1, uint32_t *arow, const uint32_t *erow,
                         const uint16_t *dr_row, const uint16_t *dg_row, const uint16_t *db_row,
                         const uint16_t *sr_row, const uint16_t *sg_row, const uint16_t *sb_row,
                         int has_spec, int has_em) {
    if (has_spec) {
        if (has_em)
            return combine_row_core(rx0, rx1, arow, erow, dr_row, dg_row, db_row, sr_row, sg_row, sb_row, 1, 1);
        return combine_row_core(rx0, rx1, arow, erow, dr_row, dg_row, db_row, sr_row, sg_row, sb_row, 1, 0);
    }
    if (has_em)
        return combine_row_core(rx0, rx1, arow, erow, dr_row, dg_row, db_row, sr_row, sg_row, sb_row, 0, 1);
    return combine_row_core(rx0, rx1, arow, erow, dr_row, dg_row, db_row, sr_row, sg_row, sb_row, 0, 0);
}

#endif /* PXL_HAS_AVX2 */
