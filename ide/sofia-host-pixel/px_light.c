/* Stage 3 lighting implementation for module pixel: Normal Maps + 2D Dynamic Shadows (px_light.h).
   Pure C11, zero SDL / OS / Sofia VM calls. Per-band lighting and shadow rasterization use integer and
   fixed-point math with precomputed LUTs so 1-thread, N-thread, and full-screen OOM fallback match bit-for-bit. */
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifdef _WIN32
#include <malloc.h>
#endif

#include "px_light_internal.h"

#if (defined(__x86_64__) || defined(__i386__)) && (defined(__GNUC__) || defined(__clang__))
#include <x86intrin.h>                  /* (__rdtsc: the profile's clock) */
#define PXL_X86 1
#endif

#if defined(__GNUC__) || defined(__clang__)
#define PXL_ALWAYS_INLINE inline __attribute__((always_inline))
#define PXL_NOINLINE __attribute__((noinline))
#else
#define PXL_ALWAYS_INLINE inline
#define PXL_NOINLINE
#endif

#define PXL_PI 3.14159265358979323846

/* ---------------------------------------------------------------- diagnostics */

static int prof_on, check_on, plain_on;
static int simd_mode = -1;              /* -1 = auto, 0 = off, 1 = on (if supported) */
static int simd_avx2;

static int cpu_has_avx2(void) {
#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2 && (defined(__GNUC__) || defined(__clang__)) && (defined(__x86_64__) || defined(__i386__))
    __builtin_cpu_init();
    return __builtin_cpu_supports("avx2") != 0;
#else
    return 0;
#endif
}

static void simd_refresh(void) {
    if (simd_mode == 0)
        simd_avx2 = 0;
    else
        simd_avx2 = cpu_has_avx2();
}

void pxl_configure(int profile, int check, int plain) {
    prof_on = profile != 0;
    check_on = check != 0;
    plain_on = plain != 0;
    simd_refresh();
}

void pxl_set_simd(int mode) {
    simd_mode = mode < 0 ? -1 : (mode != 0 ? 1 : 0);
    simd_refresh();
}

int pxl_simd_active(void) { return simd_avx2; }

#if PXL_COUNT
static _Thread_local uint64_t cnt_tls[PXL_CNT_N];
#define PXL_CNT(k, n) (cnt_tls[k] += (uint64_t)(n))
#define PXL_CNT_FLUSH(b)                                                                                       \
    do {                                                                                                       \
        int c_;                                                                                                \
        for (c_ = 0; c_ < PXL_CNT_N; c_++) {                                                                   \
            (b)->cnt[c_] += cnt_tls[c_];                                                                       \
            cnt_tls[c_] = 0;                                                                                   \
        }                                                                                                      \
    } while (0)
#else
#define PXL_CNT(k, n) ((void)0)
#define PXL_CNT_FLUSH(b) ((void)0)
#endif

static inline uint64_t tick_now(void) {
#if defined(PXL_X86)
    return (uint64_t)__rdtsc();
#else
    struct timespec ts;
    timespec_get(&ts, TIME_UTC);
    return (uint64_t)ts.tv_sec * 1000000000u + (uint64_t)ts.tv_nsec;
#endif
}

uint64_t pxl_tick(void) { return tick_now(); }

/* ---------------------------------------------------------------- deterministic LUTs & integer math */

static int luts_ready;
static uint8_t spec_lut[6][256];        /* Blinn-Phong NdotH^p for p in {4, 8, 16, 32, 64, 128} */
static int spec_min_idx[6];             /* smallest index k where spec_lut[tier][k] > 0 (for bit-exact early out) */
/* Flat normal (0, 0, 127): the highlight is zero exactly when Lx^2 + Ly^2 + hz^2 >= spec_thr[tier][Lz], hz = Lz + 256
   (see the specular block in pxl_shade_band). Lz is 0..256. */
static uint32_t spec_thr[6][257];
/* The test above pays off only where most flat pixels have no highlight: the tight tiers (measured: shininess 32 and
   up faster, 4 to 16 about 5% slower), so only those use it. For those tiers, spec_min_lz[tier] is the smallest Lz
   (1..256) that can ever produce S < spec_thr[tier][Lz]; any Lz < spec_min_lz[tier] is guaranteed zero without
   computing Lx or Ly. */
static uint8_t spec_flat_fast[6];
static int spec_min_lz[6];

static inline int bitlen64(uint64_t v) {
#if defined(__GNUC__) || defined(__clang__)
    return 64 - __builtin_clzll(v);
#else
    int n = 0;
    while (v != 0) {
        v >>= 1;
        n++;
    }
    return n;
#endif
}

/* Quantize an 8.8 channel (256 = 1.0) into q discrete steps; keeps 0 -> 0 and 256 -> 256. The definition: the
   table below holds its value for every v <= 256 and q in 2..32 (built from it), so the result is the same. */
static inline uint32_t quant_chan_calc(uint32_t v, uint8_t q) {
    uint32_t step;
    if (v >= 256u)
        return 256u;
    step = (v * (uint32_t)q + 128u) >> 8;
    if (step > q)
        step = q;
    return (step * 256u + (uint32_t)(q / 2)) / (uint32_t)q;
}

static uint16_t quant_lut[PXL_QUANT_MAX + 1][257];
static uint32_t soft_rcp[PXL_SOFT_RCP_MAX + 1];
static uint32_t d3_rcp_hi[PXL_D3_RCP_MAX - PXL_SOFT_RCP_MAX];
static uint64_t spec_rcp[PXL_SPEC_HLEN_MAX + 1];
/* A point / spot light's att of u = 256 - floor(256 d2 / r4^2) (1..256 inside the radius), per falloff kind
   (att_kind): linear u, quad (u u) >> 8, cubic (((u u) >> 8) u) >> 8; att_umin the least u with att != 0. */
static uint16_t att_lut[3][257];
static int att_umin[3];

static inline int att_kind(uint8_t falloff) { return falloff == 1 ? 0 : falloff == 3 ? 2 : 1; }

void pxl_init_luts(void) {
    int k, t;
    if (luts_ready)
        return;
    for (k = 2; k <= PXL_SOFT_RCP_MAX; k++)
        soft_rcp[k] = (uint32_t)(((1ull << 32) + (uint64_t)k - 1u) / (uint64_t)k);
    for (k = PXL_SOFT_RCP_MAX + 1; k <= PXL_D3_RCP_MAX; k++)
        d3_rcp_hi[k - (PXL_SOFT_RCP_MAX + 1)] = (uint32_t)(((1ull << 36) + k - 1u) / k);
    for (k = 1; k <= PXL_SPEC_HLEN_MAX; k++) {
        uint64_t d = (uint64_t)(127 * k);
        spec_rcp[k] = ((1ull << 41) + d - 1u) / d;
    }
    for (t = 0; t < 3; t++) {
        att_umin[t] = 257;
        for (k = 0; k <= 256; k++) {
            uint32_t u = (uint32_t)k;
            uint32_t a = t == 0 ? u : t == 2 ? (((u * u) >> 8) * u) >> 8 : (u * u) >> 8;
            att_lut[t][k] = (uint16_t)a;
            if (a != 0 && att_umin[t] == 257)
                att_umin[t] = k;
        }
    }
    for (t = 2; t <= PXL_QUANT_MAX; t++) {
        for (k = 0; k < 256; k++)
            quant_lut[t][k] = (uint16_t)quant_chan_calc((uint32_t)k, (uint8_t)t);
        quant_lut[t][256] = 256u;
    }
    for (t = 0; t < 6; t++)
        spec_min_idx[t] = 256;
    for (k = 0; k < 256; k++) {
        /* Pure integer repeated squaring: bit-identical across every C library and CPU */
        uint32_t v = (uint32_t)k;
        v = (v * v + 127u) / 255u;              /* p = 2 */
        v = (v * v + 127u) / 255u;              /* p = 4 */
        spec_lut[0][k] = (uint8_t)v;
        v = (v * v + 127u) / 255u;              /* p = 8 */
        spec_lut[1][k] = (uint8_t)v;
        v = (v * v + 127u) / 255u;              /* p = 16 */
        spec_lut[2][k] = (uint8_t)v;
        v = (v * v + 127u) / 255u;              /* p = 32 */
        spec_lut[3][k] = (uint8_t)v;
        v = (v * v + 127u) / 255u;              /* p = 64 */
        spec_lut[4][k] = (uint8_t)v;
        v = (v * v + 127u) / 255u;              /* p = 128 */
        spec_lut[5][k] = (uint8_t)v;
        for (t = 0; t < 6; t++)
            if (spec_lut[t][k] > 0 && k < spec_min_idx[t])
                spec_min_idx[t] = k;
    }
    for (t = 0; t < 6; t++)
        spec_flat_fast[t] = (uint8_t)(spec_min_idx[t] >= 200);
    for (t = 0; t < 6; t++) {
        spec_min_lz[t] = 257;
        for (k = 0; k <= 256; k++) {
            /* T = floor(255 * hz / spec_min_idx) + 1; (T * T clamped: S never gets near 2^31) */
            uint64_t tt = (uint64_t)(255 * (256 + k)) / (uint64_t)spec_min_idx[t] + 1u, t2 = tt * tt;
            spec_thr[t][k] = t2 > 0x7FFFFFFFull ? 0x7FFFFFFFu : (uint32_t)t2;
        }
    }
    /* Compute exact lower bound LB(Lz) = min { p^2 + q^2 : (p+1)^2 + (q+1)^2 > 65536 - (Lz+1)^2 } for Lz in 1..256.
       Because Lz >= 1 implies lz >= 1 and d3^2 <= dx^2 + dy^2 + lz^2, any integer (dx, dy, lz) with this Lz satisfies
       Lx^2 + Ly^2 >= LB(Lz), so if LB(Lz) + (Lz + 256)^2 >= spec_thr[t][Lz], no highlight can occur at this Lz. */
    for (k = 1; k <= 256; k++) {
        int need = 65536 - (k + 1) * (k + 1) + 1;
        uint32_t lb = 0;
        if (need > 2) {
            int p, q = 256;
            lb = 256u * 256u * 2u;
            for (p = 0; p <= 256; p++) {
                int p1_sq = (p + 1) * (p + 1);
                while (q > 0 && p1_sq + q * q >= need)
                    q--;
                if (p1_sq + (q + 1) * (q + 1) >= need) {
                    uint32_t s = (uint32_t)(p * p + q * q);
                    if (s < lb)
                        lb = s;
                }
            }
        }
        {
            uint32_t s_min = lb + (uint32_t)((k + 256) * (k + 256));
            for (t = 0; t < 6; t++)
                if (spec_min_lz[t] == 257 && s_min < spec_thr[t][k])
                    spec_min_lz[t] = k;
        }
    }
    simd_refresh();
    luts_ready = 1;
}

/* floor(sqrt(v)). The double root is at most one off (IEEE sqrt is correctly rounded); the integer steps after it
   make the result exact, so it is the same on every CPU and C library (and about 3x faster than a bit loop). */
static inline double fast_sqrt_pos(double x) {
#if defined(PXL_X86) && defined(__SSE2__)
    return _mm_cvtsd_f64(_mm_sqrt_sd(_mm_setzero_pd(), _mm_set_sd(x)));
#else
    return sqrt(x);
#endif
}

static inline uint32_t isqrt32_in(uint32_t v) {
    uint64_t r = (uint32_t)fast_sqrt_pos((double)v), v64 = v;
    while (r * r > v64)
        r--;
    while ((r + 1) * (r + 1) <= v64)
        r++;
    return (uint32_t)r;
}

static inline uint32_t isqrt64_in(uint64_t v) {
    uint64_t r;
    if (v <= 0xFFFFFFFFull)
        return isqrt32_in((uint32_t)v);
    r = (uint64_t)fast_sqrt_pos((double)v);
    if (r > 0xFFFFFFFFull)
        r = 0xFFFFFFFFull;                      /* (keeps r * r below 2^64) */
    while (r * r > v)
        r--;
    while (r < 0xFFFFFFFFull && (r + 1) * (r + 1) <= v)
        r++;
    return (uint32_t)r;
}

/* For 0 <= a <= d, floor(256*a/d) = (a * ceil(2^p/d)) >> (p-8) when
   256*d*(d-1) < 2^p: for a < d the error is below 1/d, and a == d gives 256.
   Reuse the p=32 shadow table up to 4096, aligning it to p=36 in a 64-bit register.
   Only the larger divisors need a p=36 table, whose entries fit in uint32_t. */
static inline uint64_t direction_rcp(uint32_t d) {
    if (d <= PXL_SOFT_RCP_MAX)
        return d == 1 ? 1ull << 36 : (uint64_t)soft_rcp[d] << 4;
    if (d <= PXL_D3_RCP_MAX)
        return d3_rcp_hi[d - (PXL_SOFT_RCP_MAX + 1)];
    return 0;
}

static inline int32_t direction_component(int32_t a, uint32_t d, uint64_t rcp) {
    if (rcp) {
        uint32_t mag = (uint32_t)(a < 0 ? -a : a);
        int32_t q = (int32_t)((mag * rcp) >> 28);
        return a < 0 ? -q : q;
    }
    return (a * 256) / (int32_t)d;
}

uint32_t pxl_isqrt32(uint32_t v) { return isqrt32_in(v); }
uint32_t pxl_isqrt64(uint64_t v) { return isqrt64_in(v); }

static inline int clamp_i(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

static inline int32_t floor_div16(int32_t v) {
    return v >= 0 ? (v >> 4) : -(((-v) + 15) >> 4);
}

/* floor(n / d) and ceil(n / d) for d > 0 */
static inline int64_t fdiv64(int64_t n, int64_t d) {
    int64_t q = n / d;
    return (n % d != 0 && n < 0) ? q - 1 : q;
}

static inline int64_t cdiv64(int64_t n, int64_t d) {
    int64_t q = n / d;
    return (n % d != 0 && n > 0) ? q + 1 : q;
}

static inline int32_t q4(double v) {
    double s = floor(v * 16.0 + 0.5);
    if (isnan(s))
        return 0;
    if (s < -200000000.0)
        return -200000000;
    if (s > 200000000.0)
        return 200000000;
    return (int32_t)s;
}

uint32_t pxl_pack_normal_d(double nx, double ny, double nz, uint8_t mat_id) {
    double len;
    int ix, iy, iz;
    if (nz < 0.0)
        nz = 0.0;
    len = sqrt(nx * nx + ny * ny + nz * nz);
    if (!(len > 1e-9))
        return PXL_PACK_NORM(0, 0, 127, mat_id);
    ix = clamp_i((int)floor(nx / len * 127.0 + 0.5), -127, 127);
    iy = clamp_i((int)floor(ny / len * 127.0 + 0.5), -127, 127);
    iz = clamp_i((int)floor(nz / len * 127.0 + 0.5), 0, 127);
    return PXL_PACK_NORM(ix, iy, iz, mat_id);
}

void pxl_norm_mat_from_2x2(double a, double b, double c, double d, PxlNormMat *out) {
    double det = a * d - b * c;
    double ad = fabs(det), s_avg, inv, n00, n01, n10, n11, nzz, mx;
    if (!(ad > 1e-12) || !isfinite(ad)) {
        out->m00 = 256;
        out->m01 = 0;
        out->m10 = 0;
        out->m11 = 256;
        out->mzz = 256;
        out->uniform = 1;
        return;
    }
    s_avg = sqrt(ad);
    inv = s_avg / det;                          /* keeps sign for mirror flip (det < 0) */
    n00 = inv * d;
    n01 = -inv * c;
    n10 = -inv * b;
    n11 = inv * a;
    nzz = 1.0;
    /* Check if (n00, n01; n10, n11) is orthonormal (uniform scale + rotation/mirror) */
    if (fabs(n00 * n00 + n10 * n10 - 1.0) < 1e-4 && fabs(n01 * n01 + n11 * n11 - 1.0) < 1e-4
        && fabs(n00 * n01 + n10 * n11) < 1e-4) {
        out->m00 = (int16_t)clamp_i((int)floor(n00 * 256.0 + 0.5), -256, 256);
        out->m01 = (int16_t)clamp_i((int)floor(n01 * 256.0 + 0.5), -256, 256);
        out->m10 = (int16_t)clamp_i((int)floor(n10 * 256.0 + 0.5), -256, 256);
        out->m11 = (int16_t)clamp_i((int)floor(n11 * 256.0 + 0.5), -256, 256);
        out->mzz = 256;
        out->uniform = 1;
        return;
    }
    mx = fabs(n00);
    if (fabs(n01) > mx) mx = fabs(n01);
    if (fabs(n10) > mx) mx = fabs(n10);
    if (fabs(n11) > mx) mx = fabs(n11);
    if (nzz > mx) mx = nzz;
    if (mx > 1.0) {
        double sc = 1.0 / mx;
        n00 *= sc;
        n01 *= sc;
        n10 *= sc;
        n11 *= sc;
        nzz *= sc;
    }
    out->m00 = (int16_t)clamp_i((int)floor(n00 * 256.0 + 0.5), -256, 256);
    out->m01 = (int16_t)clamp_i((int)floor(n01 * 256.0 + 0.5), -256, 256);
    out->m10 = (int16_t)clamp_i((int)floor(n10 * 256.0 + 0.5), -256, 256);
    out->m11 = (int16_t)clamp_i((int)floor(n11 * 256.0 + 0.5), -256, 256);
    out->mzz = (int16_t)clamp_i((int)floor(nzz * 256.0 + 0.5), 1, 256);
    out->uniform = 0;
}

uint32_t pxl_xform_normal(uint32_t packed_local, const PxlNormMat *nm, uint8_t mat_id) {
    int lx = (int)(int8_t)(packed_local & 0xFFu);
    int ly = (int)(int8_t)((packed_local >> 8) & 0xFFu);
    int lz = (int)((packed_local >> 16) & 0xFFu);
    int wx = (nm->m00 * lx + nm->m01 * ly + 128) >> 8;
    int wy = (nm->m10 * lx + nm->m11 * ly + 128) >> 8;
    int wz = nm->uniform ? lz : ((nm->mzz * lz + 128) >> 8);
    if (nm->uniform) {
        wx = clamp_i(wx, -127, 127);
        wy = clamp_i(wy, -127, 127);
        wz = clamp_i(wz, 0, 127);
        return PXL_PACK_NORM(wx, wy, wz, mat_id);
    }
    {
        uint32_t l2 = (uint32_t)(wx * wx + wy * wy + wz * wz);
        uint32_t len = pxl_isqrt32(l2);
        if (len == 0)
            return PXL_PACK_NORM(0, 0, 127, mat_id);
        wx = clamp_i((wx * 127) / (int)len, -127, 127);
        wy = clamp_i((wy * 127) / (int)len, -127, 127);
        wz = clamp_i((wz * 127) / (int)len, 0, 127);
        return PXL_PACK_NORM(wx, wy, wz, mat_id);
    }
}

/* ---------------------------------------------------------------- band buffer & lit group pools */

static void *pxl_alloc32(size_t bytes) {
    if (bytes == 0)
        bytes = 32;
#ifdef _WIN32
    return _aligned_malloc(bytes, 32);
#else
    void *p = NULL;
    return posix_memalign(&p, 32, bytes) == 0 ? p : NULL;
#endif
}

static void pxl_free32(void *p) {
    if (p == NULL)
        return;
#ifdef _WIN32
    _aligned_free(p);
#else
    free(p);
#endif
}

int pxl_band_ensure(PxlBandBuf *buf, int width, int height, int need_spec, int need_emissive) {
    size_t npix = (size_t)width * (size_t)height;
    int acc_stride = (width + 15) & ~15;
    size_t acc_pix = (size_t)acc_stride * (size_t)height;
    if (npix > buf->cap_pix) {
        uint32_t *a = (uint32_t *)realloc(buf->albedo, npix * sizeof(uint32_t));
        uint32_t *n = a != NULL ? (uint32_t *)realloc(buf->normal, npix * sizeof(uint32_t)) : NULL;
        uint8_t *sh = n != NULL ? (uint8_t *)realloc(buf->shadow, npix * sizeof(uint8_t)) : NULL;
        if (a != NULL) buf->albedo = a;
        if (n != NULL) buf->normal = n;
        if (sh != NULL) buf->shadow = sh;
        if (a == NULL || n == NULL || sh == NULL)
            return 0;
        buf->cap_pix = npix;
    }
    if (acc_pix > buf->cap_acc) {
        uint16_t *d = (uint16_t *)pxl_alloc32(acc_pix * 3 * sizeof(uint16_t));
        if (d == NULL)
            return 0;
        pxl_free32(buf->diff_r);
        buf->diff_r = d;
        buf->cap_acc = acc_pix;
    }
    if (buf->diff_r != NULL) {
        buf->diff_g = buf->diff_r + acc_pix;
        buf->diff_b = buf->diff_r + acc_pix * 2;
    }
    if (need_spec) {
        if (acc_pix > buf->cap_spec) {
            uint16_t *sp = (uint16_t *)pxl_alloc32(acc_pix * 3 * sizeof(uint16_t));
            if (sp == NULL)
                return 0;
            pxl_free32(buf->spec_r);
            buf->spec_r = sp;
            buf->cap_spec = acc_pix;
        }
        buf->spec_g = buf->spec_r + acc_pix;
        buf->spec_b = buf->spec_r + acc_pix * 2;
    } else if (buf->spec_r != NULL && buf->cap_spec >= acc_pix) {
        buf->spec_g = buf->spec_r + acc_pix;
        buf->spec_b = buf->spec_r + acc_pix * 2;
    }
    if (need_emissive && npix > buf->cap_emissive) {
        uint32_t *em = (uint32_t *)realloc(buf->emissive, npix * sizeof(uint32_t));
        if (em == NULL)
            return 0;
        buf->emissive = em;
        buf->cap_emissive = npix;
    }
    if (height > buf->cap_rows) {
        int16_t *x0 = (int16_t *)realloc(buf->dirty_x0, (size_t)height * sizeof(int16_t));
        int16_t *x1 = x0 != NULL ? (int16_t *)realloc(buf->dirty_x1, (size_t)height * sizeof(int16_t)) : NULL;
        if (x0 != NULL) buf->dirty_x0 = x0;
        if (x1 != NULL) buf->dirty_x1 = x1;
        if (x0 == NULL || x1 == NULL)
            return 0;
        buf->cap_rows = height;
    }
    if (buf->capspans < PXL_MAX_SHADOW_QUADS) {   /* (a light has quads or wedges, never both) */
        PxlSpan *sp = (PxlSpan *)realloc(buf->spans, PXL_MAX_SHADOW_QUADS * sizeof(PxlSpan));
        if (sp == NULL)
            return 0;
        buf->spans = sp;
        buf->capspans = PXL_MAX_SHADOW_QUADS;
    }
    buf->width = width;
    buf->height = height;
    buf->acc_stride = acc_stride;
    return 1;
}

void pxl_band_free(PxlBandBuf *buf) {
    free(buf->albedo);
    free(buf->normal);
    free(buf->emissive);
    pxl_free32(buf->diff_r);
    pxl_free32(buf->spec_r);
    free(buf->shadow);
    free(buf->dirty_x0);
    free(buf->dirty_x1);
    free(buf->spans);
    free(buf->band_wdda);
    free(buf->band_swdda);
    memset(buf, 0, sizeof *buf);
}

void pxl_band_begin(PxlBandBuf *buf, int y0_buf, int r0, int r1, int x0, int x1, int need_emissive) {
    int Y, n = x1 - x0 + 1;
    if (n <= 0 || r0 > r1)
        return;
    for (Y = r0; Y <= r1; Y++) {
        int r = Y - y0_buf, i;
        size_t off = (size_t)r * (size_t)buf->width + (size_t)x0;
        memset(buf->albedo + off, 0, (size_t)n * sizeof(uint32_t));
        for (i = 0; i < n; i++)
            buf->normal[off + (size_t)i] = PXL_FLAT_NORM;
        if (need_emissive)
            memset(buf->emissive + off, 0, (size_t)n * sizeof(uint32_t));
        buf->dirty_x0[r] = (int16_t)x0;
        buf->dirty_x1[r] = (int16_t)x1;
    }
}

void pxl_litgroup_reset(PxlLitGroup *lg, uint32_t ambient, uint8_t quantize, uint8_t debug_mode) {
    lg->ambient = ambient & 0xFFFFFFu;
    lg->quantize = quantize;
    lg->debug_mode = debug_mode;
    lg->has_normal_tex = 0;
    lg->has_spec = 0;
    lg->has_emissive_blend = 0;
    lg->nlights_total = 0;
    lg->nlights_culled = 0;
    lg->mats[0].spec_str = 0;
    lg->mats[0].spec_tier = 2;
    lg->mats[0].emissive = 0;
    lg->mats[0].pad = 0;
    lg->nmats = 1;
    lg->nlights = 0;
    lg->noccs = 0;
    lg->noccs_total = 0;
    lg->nsegs = 0;
    lg->nquads = 0;
    lg->nwedges = 0;
    lg->nsofts = 0;
    lg->gx0 = 0;
    lg->gx1 = -1;
    lg->gy0 = 0;
    lg->gy1 = -1;
}

void pxl_litgroup_free(PxlLitGroup *lg) {
    free(lg->occs);
    free(lg->segs);
    free(lg->quads);
    free(lg->wedges);
    free(lg->softs);
    free(lg->lz_bk);
    memset(lg, 0, sizeof *lg);
}

PxlOcc *pxl_litgroup_occ_slot(PxlLitGroup *lg) {
    PxlOcc *oc;
    if (lg->noccs >= PXL_MAX_OCCS)
        return NULL;
    if (lg->noccs == lg->capoccs) {
        int ncap = lg->capoccs ? lg->capoccs * 2 : 64;
        PxlOcc *no;
        if (ncap > PXL_MAX_OCCS)
            ncap = PXL_MAX_OCCS;
        no = (PxlOcc *)realloc(lg->occs, (size_t)ncap * sizeof(PxlOcc));
        if (no == NULL)
            return NULL;
        lg->occs = no;
        lg->capoccs = ncap;
    }
    oc = &lg->occs[lg->noccs];
    memset(oc, 0, sizeof *oc);
    return oc;
}

uint8_t pxl_litgroup_add_mat(PxlLitGroup *lg, uint8_t spec_str, uint8_t spec_tier, uint8_t emissive) {
    int k;
    if (spec_str == 0 && emissive == 0)
        return 0;
    if (spec_tier > 5)
        spec_tier = 5;
    for (k = 1; k < lg->nmats; k++)
        if (lg->mats[k].spec_str == spec_str && lg->mats[k].spec_tier == spec_tier && lg->mats[k].emissive == emissive)
            return (uint8_t)k;
    if (lg->nmats >= PXL_MAX_MATS)
        return 0;
    k = lg->nmats++;
    lg->mats[k].spec_str = spec_str;
    lg->mats[k].spec_tier = spec_tier;
    lg->mats[k].emissive = emissive;
    lg->mats[k].pad = 0;
    if (spec_str > 0)
        lg->has_spec = 1;
    return (uint8_t)k;
}

/* ---------------------------------------------------------------- convex hull & tilemap grid merger */

typedef struct Pt2 {
    double x, y;
} Pt2;

static int cmp_pt2(const void *pa, const void *pb) {
    const Pt2 *a = (const Pt2 *)pa, *b = (const Pt2 *)pb;
    if (a->x < b->x) return -1;
    if (a->x > b->x) return 1;
    if (a->y < b->y) return -1;
    if (a->y > b->y) return 1;
    return 0;
}

static double cross2(Pt2 o, Pt2 a, Pt2 b) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

int pxl_convex_hull(const double *xy, int n, double *out_x, double *out_y) {
    Pt2 *pts, *h;
    int i, k = 0, t, m;
    if (n < 3)
        return 0;
    pts = (Pt2 *)malloc((size_t)n * sizeof(Pt2));
    h = (Pt2 *)malloc((size_t)(2 * n) * sizeof(Pt2));
    if (pts == NULL || h == NULL) {
        free(pts);
        free(h);
        return 0;
    }
    for (i = 0; i < n; i++) {
        pts[i].x = xy[2 * i];
        pts[i].y = xy[2 * i + 1];
    }
    qsort(pts, (size_t)n, sizeof(Pt2), cmp_pt2);
    /* Remove exact duplicate points */
    m = 0;
    for (i = 0; i < n; i++)
        if (m == 0 || fabs(pts[i].x - pts[m - 1].x) > 1e-6 || fabs(pts[i].y - pts[m - 1].y) > 1e-6)
            pts[m++] = pts[i];
    if (m < 3) {
        free(pts);
        free(h);
        return 0;
    }
    /* Andrew's monotone chain: produces positive signed area in screen coords (+Y down = CW on screen) */
    for (i = 0; i < m; i++) {
        while (k >= 2 && cross2(h[k - 2], h[k - 1], pts[i]) <= 1e-6)
            k--;
        h[k++] = pts[i];
    }
    t = k + 1;
    for (i = m - 2; i >= 0; i--) {
        while (k >= t && cross2(h[k - 2], h[k - 1], pts[i]) <= 1e-6)
            k--;
        h[k++] = pts[i];
    }
    k--;                                        /* drop repeated start vertex */
    if (k < 3) {
        free(pts);
        free(h);
        return 0;
    }
    /* Deterministic vertex decimation if hull exceeds PXL_MAX_POLY_VERTS */
    if (k > PXL_MAX_POLY_VERTS) {
        for (i = 0; i < PXL_MAX_POLY_VERTS; i++) {
            int idx = (i * k) / PXL_MAX_POLY_VERTS;
            out_x[i] = h[idx].x;
            out_y[i] = h[idx].y;
        }
        k = PXL_MAX_POLY_VERTS;
    } else {
        for (i = 0; i < k; i++) {
            out_x[i] = h[i].x;
            out_y[i] = h[i].y;
        }
    }
    free(pts);
    free(h);
    return k;
}

int pxl_grid_to_segments(const uint8_t *solid, int cols, int rows, double tile_size, PxlSeg **out_segs, int *out_n) {
    /* Extract only boundary edges between solid (1) and empty (0) cells, then merge collinear horizontal and
       vertical runs into minimal segments. Eliminates all internal shared tile edges! Each segment runs so that
       its outward normal (dy, -dx) points out of the solid cells, the polygon-edge convention (one-sided casting). */
    PxlSeg *segs = NULL;
    int n = 0, cap = 0, r, c;
    *out_segs = NULL;
    *out_n = 0;
    if (cols <= 0 || rows <= 0 || !(tile_size > 0))
        return 1;
    /* Horizontal boundaries: top edge of solid cell (above empty) and bottom edge of solid cell (below empty) */
    for (r = 0; r <= rows; r++) {
        int dir = 0, run_start = 0;
        for (c = 0; c <= cols; c++) {
            int up = (c < cols && r > 0) ? (solid[(r - 1) * cols + c] != 0) : 0;
            int dn = (c < cols && r < rows) ? (solid[r * cols + c] != 0) : 0;
            int cur_dir = (dn && !up) ? 1 : (up && !dn) ? -1 : 0;
            if (cur_dir != dir) {
                if (dir != 0) {
                    if (n == cap) {
                        int ncap = cap ? cap * 2 : 64;
                        PxlSeg *ns = (PxlSeg *)realloc(segs, (size_t)ncap * sizeof(PxlSeg));
                        if (ns == NULL) {
                            free(segs);
                            return 0;
                        }
                        segs = ns;
                        cap = ncap;
                    }
                    /* solid below (dir 1): left to right; solid above: right to left */
                    segs[n].x0 = (dir > 0 ? run_start : c) * tile_size;
                    segs[n].y0 = r * tile_size;
                    segs[n].x1 = (dir > 0 ? c : run_start) * tile_size;
                    segs[n].y1 = r * tile_size;
                    n++;
                }
                dir = cur_dir;
                run_start = c;
            }
        }
    }
    /* Vertical boundaries: left/right edges between solid and empty cells */
    for (c = 0; c <= cols; c++) {
        int dir = 0, run_start = 0;
        for (r = 0; r <= rows; r++) {
            int lf = (r < rows && c > 0) ? (solid[r * cols + (c - 1)] != 0) : 0;
            int rt = (r < rows && c < cols) ? (solid[r * cols + c] != 0) : 0;
            int cur_dir = (rt && !lf) ? 1 : (lf && !rt) ? -1 : 0;
            if (cur_dir != dir) {
                if (dir != 0) {
                    if (n == cap) {
                        int ncap = cap ? cap * 2 : 64;
                        PxlSeg *ns = (PxlSeg *)realloc(segs, (size_t)ncap * sizeof(PxlSeg));
                        if (ns == NULL) {
                            free(segs);
                            return 0;
                        }
                        segs = ns;
                        cap = ncap;
                    }
                    /* solid right (dir 1): bottom to top; solid left: top to bottom */
                    segs[n].x0 = c * tile_size;
                    segs[n].y0 = (dir > 0 ? r : run_start) * tile_size;
                    segs[n].x1 = c * tile_size;
                    segs[n].y1 = (dir > 0 ? run_start : r) * tile_size;
                    n++;
                }
                dir = cur_dir;
                run_start = r;
            }
        }
    }
    *out_segs = segs;
    *out_n = n;
    return 1;
}

/* ---------------------------------------------------------------- shadow pre-pass (single-threaded) */

static void push_quad(PxlLitGroup *lg, PxlLight *lt, double x0, double y0, double x1, double y1, double x2, double y2,
                      double x3, double y3, uint8_t opacity, int screen_h) {
    PxlShadowQuad *q;
    int32_t miny, maxy;
    int iy0, iy1, k;
    if (lt->quad_count >= PXL_MAX_SHADOW_QUADS || opacity == 0)
        return;
    if (lg->nquads == lg->capquads) {
        int ncap = lg->capquads ? lg->capquads * 2 : 256;
        PxlShadowQuad *nq = (PxlShadowQuad *)realloc(lg->quads, (size_t)ncap * sizeof(PxlShadowQuad));
        if (nq == NULL)
            return;
        lg->quads = nq;
        lg->capquads = ncap;
    }
    q = &lg->quads[lg->nquads];
    q->vx[0] = q4(x0); q->vy[0] = q4(y0);
    q->vx[1] = q4(x1); q->vy[1] = q4(y1);
    q->vx[2] = q4(x2); q->vy[2] = q4(y2);
    q->vx[3] = q4(x3); q->vy[3] = q4(y3);
    miny = maxy = q->vy[0];
    for (k = 1; k < 4; k++) {
        if (q->vy[k] < miny) miny = q->vy[k];
        if (q->vy[k] > maxy) maxy = q->vy[k];
    }
    iy0 = floor_div16(miny + 7);
    iy1 = floor_div16(maxy + 7) - 1;
    if (iy0 < lt->by0) iy0 = lt->by0;
    if (iy1 > lt->by1) iy1 = lt->by1;
    if (iy0 < 0) iy0 = 0;
    if (iy1 >= screen_h) iy1 = screen_h - 1;
    if (iy0 > iy1)
        return;
    q->y0 = (int16_t)iy0;
    q->y1 = (int16_t)iy1;
    q->opacity = opacity;
    lg->nquads++;
    lt->quad_count++;
}

static void set_hp(PxlHalfPlane *h, int32_t ox4, int32_t oy4, int64_t dx, int64_t dy, int sign) {
    /* boundary through O = (ox4, oy4) along D = (dx, dy); inside: sign * cross(D, X - O) >= 0 */
    h->ox4 = ox4;
    h->oy4 = oy4;
    h->a = (int32_t)(sign > 0 ? -dy : dy);
    h->b = (int32_t)(sign > 0 ? dx : -dx);
}

static int wedge_rows(PxlWedge *w, const PxlLight *lt) {
    /* the rows of the light's box the wedge can reach: the box clipped by each half-plane moved 2 px outward, in
       double. Only a bound (each row is then cut exactly in integers); 0: it cannot touch the box at all */
    double xs[2][12], ys[2][12], miny, maxy;
    int n = 4, k, i, cur = 0, iy0, iy1;
    xs[0][0] = lt->bx0;
    ys[0][0] = lt->by0;
    xs[0][1] = lt->bx1 + 1.0;
    ys[0][1] = lt->by0;
    xs[0][2] = lt->bx1 + 1.0;
    ys[0][2] = lt->by1 + 1.0;
    xs[0][3] = lt->bx0;
    ys[0][3] = lt->by1 + 1.0;
    for (k = 0; k < w->nhp; k++) {
        const PxlHalfPlane *h = &w->hp[k];
        double a = h->a, b = h->b, nl = sqrt(a * a + b * b), ox = h->ox4 / 16.0, oy = h->oy4 / 16.0;
        int m = 0, nxt = cur ^ 1;
        if (!(nl > 0.0))
            continue;
        for (i = 0; i < n; i++) {
            int j = i + 1 < n ? i + 1 : 0;
            double fi = (a * (xs[cur][i] - ox) + b * (ys[cur][i] - oy)) / nl + 2.0;
            double fj = (a * (xs[cur][j] - ox) + b * (ys[cur][j] - oy)) / nl + 2.0;
            if (fi >= 0.0) {
                xs[nxt][m] = xs[cur][i];
                ys[nxt][m] = ys[cur][i];
                m++;
            }
            if ((fi >= 0.0) != (fj >= 0.0)) {
                double t = fi / (fi - fj);
                xs[nxt][m] = xs[cur][i] + (xs[cur][j] - xs[cur][i]) * t;
                ys[nxt][m] = ys[cur][i] + (ys[cur][j] - ys[cur][i]) * t;
                m++;
            }
        }
        n = m;
        cur = nxt;
        if (n == 0)
            return 0;
    }
    miny = maxy = ys[cur][0];
    for (i = 1; i < n; i++) {
        if (ys[cur][i] < miny) miny = ys[cur][i];
        if (ys[cur][i] > maxy) maxy = ys[cur][i];
    }
    iy0 = (int)floor(miny) - 1;
    iy1 = (int)ceil(maxy) + 1;
    if (iy0 < lt->by0) iy0 = lt->by0;
    if (iy1 > lt->by1) iy1 = lt->by1;
    if (iy0 > iy1)
        return 0;
    w->y0 = (int16_t)iy0;
    w->y1 = (int16_t)iy1;
    return 1;
}

static void push_wedge(PxlLitGroup *lg, PxlLight *lt, double ax, double ay, double bx, double by, uint8_t opacity) {
    /* point / spot hard shadow of edge A-B: past the edge, between the rays from the light through A and B */
    PxlWedge *w;
    int32_t ax4 = q4(ax), ay4 = q4(ay), bx4 = q4(bx), by4 = q4(by), lx4 = lt->x4, ly4 = lt->y4;
    int64_t s;
    if (opacity == 0 || lt->wedge_count >= PXL_MAX_SHADOW_QUADS)
        return;
    s = (int64_t)(ax4 - lx4) * (by4 - ly4) - (int64_t)(ay4 - ly4) * (bx4 - lx4);
    if (s == 0)
        return;                                 /* the light on the edge's line: no area */
    if (s < 0) {
        int32_t t = ax4;
        ax4 = bx4;
        bx4 = t;
        t = ay4;
        ay4 = by4;
        by4 = t;
    }
    if (lg->nwedges == lg->capwedges) {
        int ncap = lg->capwedges ? lg->capwedges * 2 : 256;
        PxlWedge *nw = (PxlWedge *)realloc(lg->wedges, (size_t)ncap * sizeof(PxlWedge));
        if (nw == NULL)
            return;
        lg->wedges = nw;
        lg->capwedges = ncap;
    }
    w = &lg->wedges[lg->nwedges];
    memset(w, 0, sizeof *w);
    w->nhp = 3;
    set_hp(&w->hp[0], lx4, ly4, (int64_t)ax4 - lx4, (int64_t)ay4 - ly4, 1);     /* B's side of the ray L->A */
    set_hp(&w->hp[1], lx4, ly4, (int64_t)bx4 - lx4, (int64_t)by4 - ly4, -1);    /* A's side of the ray L->B */
    set_hp(&w->hp[2], ax4, ay4, (int64_t)bx4 - ax4, (int64_t)by4 - ay4, -1);    /* past A-B, away from L */
    w->opacity = opacity;
    if (!wedge_rows(w, lt))
        return;
    lg->nwedges++;
    lt->wedge_count++;
}

static void extrude_edge_dir(PxlLitGroup *lg, PxlLight *lt, double ax, double ay, double bx, double by,
                             double sx, double sy, uint8_t opacity, int screen_h) {
    push_quad(lg, lt, ax, ay, bx, by, bx + sx, by + sy, ax + sx, ay + sy, opacity, screen_h);
}

static void build_quad_bounds(PxlShadowQuad *q, double x0, double y0, double x1, double y1, double x2, double y2,
                              double x3, double y3, uint8_t opacity, int ylo_lim, int yhi_lim) {
    int32_t miny, maxy;
    int iy0, iy1, k;
    q->vx[0] = q4(x0); q->vy[0] = q4(y0);
    q->vx[1] = q4(x1); q->vy[1] = q4(y1);
    q->vx[2] = q4(x2); q->vy[2] = q4(y2);
    q->vx[3] = q4(x3); q->vy[3] = q4(y3);
    miny = maxy = q->vy[0];
    for (k = 1; k < 4; k++) {
        if (q->vy[k] < miny) miny = q->vy[k];
        if (q->vy[k] > maxy) maxy = q->vy[k];
    }
    iy0 = floor_div16(miny + 7);
    iy1 = floor_div16(maxy + 7) - 1;
    if (iy0 < ylo_lim) iy0 = ylo_lim;
    if (iy1 > yhi_lim) iy1 = yhi_lim;
    q->y0 = (int16_t)iy0;
    q->y1 = (int16_t)iy1;
    q->opacity = opacity;
}

static void push_soft_occ_point(PxlLitGroup *lg, PxlLight *lt, const PxlOcc *oc, double vlx, double vly,
                                double vrx, double vry, double lx, double ly) {
    /* Analytic soft-penumbra descriptor for one convex occluder (or circle / segment) under a point/spot light.
       Convention (verified for +Y-down screen coords):
       - uL = unit(V_left - L): +cross(uL, P - V_left) is INTO shadow cone.
       - uR = unit(V_right - L): -cross(uR, P - V_right) is INTO shadow cone.
       - Outer penumbra expands away from shadow; inner umbra narrows into shadow. */
    PxlSoftOcc *so;
    double dlx = vlx - lx, dly = vly - ly, drx = vrx - lx, dry = vry - ly;
    double lenL = hypot(dlx, dly), lenR = hypot(drx, dry);
    double ulx, uly, urx, ury, rsoft = lt->softness;
    double olx, oly, orx, ory, oL_len, oR_len;
    double ilx, ily, irx, iry, iL_len, iR_len;
    double nex, ney, nel;
    int k;
    if (lt->soft_count >= PXL_MAX_SOFT_OCCS || lenL < 1e-2 || lenR < 1e-2)
        return;
    if (lg->nsofts == lg->capsofts) {
        int ncap = lg->capsofts ? lg->capsofts * 2 : 64;
        PxlSoftOcc *ns = (PxlSoftOcc *)realloc(lg->softs, (size_t)ncap * sizeof(PxlSoftOcc));
        if (ns == NULL)
            return;
        lg->softs = ns;
        lg->capsofts = ncap;
    }
    ulx = dlx / lenL; uly = dly / lenL;
    urx = drx / lenR; ury = dry / lenR;
    /* Outer penumbra rays: light source shifted INTO shadow side -> ray through V tilts OUTWARD */
    olx = vlx - (lx + rsoft * (-uly));
    oly = vly - (ly + rsoft * ( ulx));
    orx = vrx - (lx + rsoft * ( ury));
    ory = vry - (ly + rsoft * (-urx));
    oL_len = hypot(olx, oly);
    oR_len = hypot(orx, ory);
    if (oL_len < 1e-3 || oR_len < 1e-3)
        return;
    olx /= oL_len; oly /= oL_len;
    orx /= oR_len; ory /= oR_len;

    so = &lg->softs[lg->nsofts];
    memset(so, 0, sizeof *so);
    {
        /* Outer wedge: past V_left -> V_right, and between the outer rays when they open less than 180 deg (else
           the near edge alone bounds it; the per-pixel test below decides each point either way) */
        int32_t vl4x = q4(vlx), vl4y = q4(vly), vr4x = q4(vrx), vr4y = q4(vry);
        int64_t olx_i = (int64_t)floor(olx * 16384.0 + 0.5), oly_i = (int64_t)floor(oly * 16384.0 + 0.5);
        int64_t orx_i = (int64_t)floor(orx * 16384.0 + 0.5), ory_i = (int64_t)floor(ory * 16384.0 + 0.5);
        PxlWedge *w = &so->wouter;
        set_hp(&w->hp[0], vl4x, vl4y, (int64_t)vr4x - vl4x, (int64_t)vr4y - vl4y, -1);
        w->nhp = 1;
        if (olx_i * ory_i - oly_i * orx_i > 0) {
            set_hp(&w->hp[1], vl4x, vl4y, olx_i, oly_i, 1);
            set_hp(&w->hp[2], vr4x, vr4y, orx_i, ory_i, -1);
            w->nhp = 3;
        }
        w->opacity = oc->opacity;
        if (!wedge_rows(w, lt))
            return;

        /* Inner umbra rays: light source shifted OUTWARD -> ray tilts INWARD (they may meet: a triangle) */
        ilx = vlx - (lx - rsoft * (-uly));
        ily = vly - (ly - rsoft * ( ulx));
        irx = vrx - (lx - rsoft * ( ury));
        iry = vry - (ly - rsoft * (-urx));
        iL_len = hypot(ilx, ily);
        iR_len = hypot(irx, iry);
        if (iL_len > 1e-3 && iR_len > 1e-3 && oc->self_shadow) {
            double denom, nx = vry - vly, ny = -(vrx - vlx);
            int ok = 1;
            ilx /= iL_len; ily /= iL_len;
            irx /= iR_len; iry /= iR_len;
            denom = ilx * iry - ily * irx;
            if (!(ilx * nx + ily * ny > 0.0 && irx * nx + iry * ny > 0.0))
                ok = 0;                         /* an inner ray not going past the near edge: no umbra */
            else if (denom < -1e-6) {
                /* Rays converge ahead: the umbra is a finite triangle; none when it is under half a point */
                double tL = ((vrx - vlx) * iry - (vry - vly) * irx) / denom;
                ok = tL > 0.5;
            }
            if (ok) {
                PxlWedge *u = &so->wumbra;
                set_hp(&u->hp[0], vl4x, vl4y, (int64_t)vr4x - vl4x, (int64_t)vr4y - vl4y, -1);
                set_hp(&u->hp[1], vl4x, vl4y, (int64_t)floor(ilx * 16384.0 + 0.5), (int64_t)floor(ily * 16384.0 + 0.5), 1);
                set_hp(&u->hp[2], vr4x, vr4y, (int64_t)floor(irx * 16384.0 + 0.5), (int64_t)floor(iry * 16384.0 + 0.5), -1);
                u->nhp = 3;
                u->opacity = oc->opacity;
                so->has_umbra = wedge_rows(u, lt);
            }
        }
    }

    so->vlx4 = q4(vlx); so->vly4 = q4(vly);
    so->vrx4 = q4(vrx); so->vry4 = q4(vry);
    so->ulx16 = (int32_t)floor(ulx * 65536.0 + 0.5);
    so->uly16 = (int32_t)floor(uly * 65536.0 + 0.5);
    so->urx16 = (int32_t)floor(urx * 65536.0 + 0.5);
    so->ury16 = (int32_t)floor(ury * 65536.0 + 0.5);
    so->k_left16 = (int32_t)floor((rsoft / lenL) * 65536.0 + 0.5);
    so->k_right16 = (int32_t)floor((rsoft / lenR) * 65536.0 + 0.5);
    if (so->k_left16 < 1) so->k_left16 = 1;
    if (so->k_right16 < 1) so->k_right16 = 1;

    nex = vry - vly;
    ney = -(vrx - vlx);
    nel = hypot(nex, ney);
    if (nel < 1e-6)
        return;
    so->near_ax4 = so->vlx4;
    so->near_ay4 = so->vly4;
    so->near_nx16 = (int32_t)floor((nex / nel) * 65536.0 + 0.5);
    so->near_ny16 = (int32_t)floor((ney / nel) * 65536.0 + 0.5);

    so->self_shadow = oc->self_shadow;
    so->opacity = oc->opacity;
    so->is_dir = 0;
    so->max_dist4 = 0;
    if (!oc->self_shadow) {
        if (oc->shape == PXL_OCC_CIRCLE) {
            so->is_circle = 1;
            so->cx4 = q4(oc->cx);
            so->cy4 = q4(oc->cy);
            so->cr4 = q4(oc->cr);
            so->bx0_4 = so->cx4 - so->cr4;
            so->bx1_4 = so->cx4 + so->cr4;
            so->by0_4 = so->cy4 - so->cr4;
            so->by1_4 = so->cy4 + so->cr4;
        } else if (oc->shape == PXL_OCC_POLY) {
            so->hull_n = oc->nverts;
            for (k = 0; k < oc->nverts; k++) {
                int32_t hx = q4(oc->vx[k]), hy = q4(oc->vy[k]);
                so->hull_x4[k] = hx;
                so->hull_y4[k] = hy;
                if (k == 0) {
                    so->bx0_4 = so->bx1_4 = hx;
                    so->by0_4 = so->by1_4 = hy;
                } else {
                    if (hx < so->bx0_4) so->bx0_4 = hx;
                    if (hx > so->bx1_4) so->bx1_4 = hx;
                    if (hy < so->by0_4) so->by0_4 = hy;
                    if (hy > so->by1_4) so->by1_4 = hy;
                }
            }
        }
    }
    lg->nsofts++;
    lt->soft_count++;
}

static void push_soft_occ_dir(PxlLitGroup *lg, PxlLight *lt, const PxlOcc *oc, double vlx, double vly,
                              double vrx, double vry, double ux, double uy, double max_len, int screen_h) {
    /* Soft penumbra for DirLight: parallel silhouette rays (ux, uy) away from light, angular spread tan(softDeg) */
    PxlSoftOcc *so;
    double tan_s = tan(lt->softness * PXL_PI / 180.0);
    double px = -uy, py = ux;                   /* +cross(u, p) = +1 (into shadow side for V_left) */
    double nex = vry - vly, ney = -(vrx - vlx), nel = hypot(nex, ney);
    double back_ext = 0.0, far_len, spread;
    int k;
    if (lt->soft_count >= PXL_MAX_SOFT_OCCS || !(max_len > 0.5) || nel < 1e-6)
        return;
    if (oc->shape == PXL_OCC_CIRCLE) {
        back_ext = oc->cr;
    } else if (oc->shape == PXL_OCC_POLY) {
        for (k = 0; k < oc->nverts; k++) {
            double d = ((oc->vx[k] - vlx) * nex + (oc->vy[k] - vly) * ney) / nel;
            if (d > back_ext)
                back_ext = d;
        }
    }
    far_len = max_len + back_ext;
    spread = far_len * tan_s;
    if (lg->nsofts == lg->capsofts) {
        int ncap = lg->capsofts ? lg->capsofts * 2 : 64;
        PxlSoftOcc *ns = (PxlSoftOcc *)realloc(lg->softs, (size_t)ncap * sizeof(PxlSoftOcc));
        if (ns == NULL)
            return;
        lg->softs = ns;
        lg->capsofts = ncap;
    }
    so = &lg->softs[lg->nsofts];
    memset(so, 0, sizeof *so);
    /* Outer quad expands left by -p*spread and right by +p*spread */
    build_quad_bounds(&so->outer, vlx, vly, vrx, vry, vrx + ux * far_len + px * spread,
                      vry + uy * far_len + py * spread, vlx + ux * far_len - px * spread,
                      vly + uy * far_len - py * spread, oc->opacity, lt->by0,
                      lt->by1 < screen_h - 1 ? lt->by1 : screen_h - 1);
    if (so->outer.y0 > so->outer.y1)
        return;

    so->vlx4 = q4(vlx); so->vly4 = q4(vly);
    so->vrx4 = q4(vrx); so->vry4 = q4(vry);
    so->ulx16 = (int32_t)floor(ux * 65536.0 + 0.5);
    so->uly16 = (int32_t)floor(uy * 65536.0 + 0.5);
    so->urx16 = so->ulx16;
    so->ury16 = so->uly16;
    so->k_left16 = (int32_t)floor(tan_s * 65536.0 + 0.5);
    if (so->k_left16 < 1) so->k_left16 = 1;
    so->k_right16 = so->k_left16;

    so->near_ax4 = so->vlx4;
    so->near_ay4 = so->vly4;
    so->near_nx16 = (int32_t)floor((nex / nel) * 65536.0 + 0.5);
    so->near_ny16 = (int32_t)floor((ney / nel) * 65536.0 + 0.5);

    so->self_shadow = oc->self_shadow;
    so->opacity = oc->opacity;
    so->is_dir = 1;
    {
        /* The shadow reaches far_len along (ux, uy); the per-pixel test measures near_d across the near edge, and a
           point far_len along u from the edge is far_len * cos(n, u) across it (the outer quad's far edge) */
        double ndotu = (nex * ux + ney * uy) / nel;
        if (!(ndotu > 1e-3))
            return;                             /* the shadow runs along the edge: no area */
        so->max_dist4 = q4(far_len * ndotu);
        if (so->max_dist4 < 1)
            so->max_dist4 = 1;                  /* (0 would mean no limit) */
    }
    if (!oc->self_shadow) {
        if (oc->shape == PXL_OCC_CIRCLE) {
            so->is_circle = 1;
            so->cx4 = q4(oc->cx);
            so->cy4 = q4(oc->cy);
            so->cr4 = q4(oc->cr);
            so->bx0_4 = so->cx4 - so->cr4;
            so->bx1_4 = so->cx4 + so->cr4;
            so->by0_4 = so->cy4 - so->cr4;
            so->by1_4 = so->cy4 + so->cr4;
        } else if (oc->shape == PXL_OCC_POLY) {
            so->hull_n = oc->nverts;
            for (k = 0; k < oc->nverts; k++) {
                int32_t hx = q4(oc->vx[k]), hy = q4(oc->vy[k]);
                so->hull_x4[k] = hx;
                so->hull_y4[k] = hy;
                if (k == 0) {
                    so->bx0_4 = so->bx1_4 = hx;
                    so->by0_4 = so->by1_4 = hy;
                } else {
                    if (hx < so->bx0_4) so->bx0_4 = hx;
                    if (hx > so->bx1_4) so->bx1_4 = hx;
                    if (hy < so->by0_4) so->by0_4 = hy;
                    if (hy > so->by1_4) so->by1_4 = hy;
                }
            }
        }
    }
    lg->nsofts++;
    lt->soft_count++;
}

static void prepare_light_shadows(PxlLitGroup *lg, PxlLight *lt, int screen_w, int screen_h) {
    int oi;
    double lx = (double)lt->x4 / 16.0, ly = (double)lt->y4 / 16.0;
    double R = (double)lt->r4 / 16.0;
    int is_dir = (lt->kind == PXL_LIGHT_DIR);
    int soft = lt->softness > 0.01;
    /* For DirLight: shadow ray points AWAY from light: (-dlx, -dly) normalized in XY */
    double dux = 0.0, duy = 0.0;
    lt->quad_first = lg->nquads;
    lt->quad_count = 0;
    lt->wedge_first = lg->nwedges;
    lt->wedge_count = 0;
    lt->soft_first = lg->nsofts;
    lt->soft_count = 0;
    if (!lt->cast_shadow || lg->noccs == 0)
        return;
    if (is_dir) {
        double dlen = hypot((double)(-lt->dlx8), (double)(-lt->dly8));
        if (dlen < 1e-6)
            return;                             /* light directly overhead: zero 2D shadow */
        dux = -(double)lt->dlx8 / dlen;
        duy = -(double)lt->dly8 / dlen;
    }
    for (oi = 0; oi < lg->noccs; oi++) {
        const PxlOcc *oc = &lg->occs[oi];
        if ((lt->mask & oc->mask) == 0 || oc->opacity == 0)
            continue;
        if (!is_dir) {
            if (oc->bx1 < lx - R || oc->bx0 > lx + R || oc->by1 < ly - R || oc->by0 > ly + R)
                continue;
        }
        if (oc->shape == PXL_OCC_CIRCLE) {
            double r = oc->cr;
            double t1x, t1y, t2x, t2y;
            if (r < 0.5)
                continue;
            if (is_dir) {
                double max_len = oc->height > 0.0 ? oc->height * lt->dir_cot_elev
                                                  : hypot((double)screen_w, (double)screen_h) + 64.0;
                /* Perpendicular to shadow direction (dux, duy): left = (+duy, -dux), right = (-duy, +dux) */
                t1x = oc->cx + duy * r;
                t1y = oc->cy - dux * r;
                t2x = oc->cx - duy * r;
                t2y = oc->cy + dux * r;
                if (soft) {
                    push_soft_occ_dir(lg, lt, oc, t1x, t1y, t2x, t2y, dux, duy, max_len, screen_h);
                } else if (oc->self_shadow) {
                    extrude_edge_dir(lg, lt, t1x, t1y, t2x, t2y, dux * max_len, duy * max_len, oc->opacity, screen_h);
                } else {
                    /* 4 back-arc chords keep the round pillar top completely unshadowed */
                    double base_a = atan2(t1y - oc->cy, t1x - oc->cx);
                    double end_a = atan2(t2y - oc->cy, t2x - oc->cx);
                    double da = end_a - base_a;
                    int k;
                    if (da < 0) da += 2.0 * PXL_PI;
                    if (da > PXL_PI + 1e-4) da -= 2.0 * PXL_PI;
                    for (k = 0; k < 4; k++) {
                        double a0 = base_a + da * (k / 4.0);
                        double a1 = base_a + da * ((k + 1) / 4.0);
                        extrude_edge_dir(lg, lt, oc->cx + cos(a0) * r, oc->cy + sin(a0) * r,
                                         oc->cx + cos(a1) * r, oc->cy + sin(a1) * r,
                                         dux * max_len, duy * max_len, oc->opacity, screen_h);
                    }
                }
            } else {
                double dx = oc->cx - lx, dy = oc->cy - ly;
                double d2 = dx * dx + dy * dy, d;
                double cos_a, sin_a, ux, uy, px, py;
                if (d2 <= r * r + 1e-4)
                    continue;                   /* light inside circle: skip */
                d = sqrt(d2);
                ux = dx / d; uy = dy / d;
                /* Tangent points T1 (left silhouette: +cross into shadow) and T2 (right silhouette) */
                cos_a = r / d;
                sin_a = sqrt(1.0 - cos_a * cos_a);
                /* Vector from C to T: (-ux*cos_a +- (-uy)*sin_a) * r */
                px = -uy; py = ux;              /* 90 deg CW from u */
                t1x = oc->cx + (-ux * cos_a - px * sin_a) * r;
                t1y = oc->cy + (-uy * cos_a - py * sin_a) * r;
                t2x = oc->cx + (-ux * cos_a + px * sin_a) * r;
                t2y = oc->cy + (-uy * cos_a + py * sin_a) * r;
                if (soft) {
                    push_soft_occ_point(lg, lt, oc, t1x, t1y, t2x, t2y, lx, ly);
                } else if (oc->self_shadow) {
                    push_wedge(lg, lt, t1x, t1y, t2x, t2y, oc->opacity);
                } else {
                    /* 4 back-arc chords from T1 through back of circle to T2 */
                    double a1 = atan2(t1y - oc->cy, t1x - oc->cx);
                    double a2 = atan2(t2y - oc->cy, t2x - oc->cx);
                    double da = a2 - a1;
                    int k;
                    /* Choose arc passing through +u (back of circle) */
                    double back_a = atan2(uy, ux);
                    double mid;
                    if (da < 0) da += 2.0 * PXL_PI;
                    mid = a1 + da * 0.5;
                    if (cos(mid - back_a) < 0)
                        da -= 2.0 * PXL_PI;
                    for (k = 0; k < 4; k++) {
                        double ang0 = a1 + da * (k / 4.0);
                        double ang1 = a1 + da * ((k + 1) / 4.0);
                        push_wedge(lg, lt, oc->cx + cos(ang0) * r, oc->cy + sin(ang0) * r,
                                   oc->cx + cos(ang1) * r, oc->cy + sin(ang1) * r, oc->opacity);
                    }
                }
            }
        } else if (oc->shape == PXL_OCC_POLY) {
            int n = oc->nverts, k, any_front = 0, any_back = 0;
            uint8_t front[PXL_MAX_POLY_VERTS];
            int idx_left = -1, idx_right = -1;
            double dots[PXL_MAX_POLY_VERTS];
            if (n < 3)
                continue;
            for (k = 0; k < n; k++) {
                int kn = (k + 1) % n;
                double ex = oc->vx[kn] - oc->vx[k], ey = oc->vy[kn] - oc->vy[k];
                double nx = ey, ny = -ex;       /* outward normal for positive-area screen polygon */
                if (is_dir)
                    dots[k] = (-dux) * nx + (-duy) * ny;
                else
                    dots[k] = (lx - oc->vx[k]) * nx + (ly - oc->vy[k]) * ny;
                front[k] = (uint8_t)(dots[k] > 1e-6);
                if (front[k]) any_front = 1;
                else any_back = 1;
            }
            if (!any_front) {
                /* The light on the boundary (on an edge or a vertex): the edges through it face it too */
                any_back = 0;
                for (k = 0; k < n; k++) {
                    front[k] = (uint8_t)(dots[k] > -1e-6);
                    if (front[k]) any_front = 1;
                    else any_back = 1;
                }
            }
            if (!any_front || !any_back)
                continue;                       /* light strictly inside polygon (or degenerate) -> skip */
            for (k = 0; k < n; k++) {
                int prev = (k + n - 1) % n;
                if (front[prev] && !front[k]) idx_left = k;
                if (!front[prev] && front[k]) idx_right = k;
            }
            if (soft && idx_left >= 0 && idx_right >= 0) {
                if (is_dir) {
                    double max_len = oc->height > 0.0 ? oc->height * lt->dir_cot_elev
                                                      : hypot((double)screen_w, (double)screen_h) + 64.0;
                    push_soft_occ_dir(lg, lt, oc, oc->vx[idx_left], oc->vy[idx_left],
                                      oc->vx[idx_right], oc->vy[idx_right], dux, duy, max_len, screen_h);
                } else {
                    push_soft_occ_point(lg, lt, oc, oc->vx[idx_left], oc->vy[idx_left],
                                        oc->vx[idx_right], oc->vy[idx_right], lx, ly);
                }
            } else {
                double max_len = is_dir ? (oc->height > 0.0 ? oc->height * lt->dir_cot_elev
                                                            : hypot((double)screen_w, (double)screen_h) + 64.0)
                                        : 0.0;
                for (k = 0; k < n; k++) {
                    int kn = (k + 1) % n;
                    /* selfShadow=0 -> back-facing edges (keeps top lit); selfShadow=1 -> front-facing edges */
                    if ((oc->self_shadow && front[k]) || (!oc->self_shadow && !front[k])) {
                        if (is_dir)
                            extrude_edge_dir(lg, lt, oc->vx[k], oc->vy[k], oc->vx[kn], oc->vy[kn],
                                             dux * max_len, duy * max_len, oc->opacity, screen_h);
                        else
                            push_wedge(lg, lt, oc->vx[k], oc->vy[k], oc->vx[kn], oc->vy[kn], oc->opacity);
                    }
                }
            }
        } else if (oc->shape == PXL_OCC_SEGMENTS) {
            int k;
            double max_len = is_dir ? (oc->height > 0.0 ? oc->height * lt->dir_cot_elev
                                                        : hypot((double)screen_w, (double)screen_h) + 64.0)
                                    : 0.0;
            for (k = 0; k < oc->seg_count; k++) {
                const PxlSeg *sg = &lg->segs[oc->seg_first + k];
                if (!is_dir) {
                    double sx0 = sg->x0 < sg->x1 ? sg->x0 : sg->x1;
                    double sx1 = sg->x0 > sg->x1 ? sg->x0 : sg->x1;
                    double sy0 = sg->y0 < sg->y1 ? sg->y0 : sg->y1;
                    double sy1 = sg->y0 > sg->y1 ? sg->y0 : sg->y1;
                    if (sx1 < lx - R || sx0 > lx + R || sy1 < ly - R || sy0 > ly + R)
                        continue;
                }
                if (oc->one_sided) {
                    /* a grid boundary: outward normal (dy, -dx); cast like a polygon edge */
                    double nx = sg->y1 - sg->y0, ny = -(sg->x1 - sg->x0);
                    double dot = is_dir ? (-dux) * nx + (-duy) * ny : (lx - sg->x0) * nx + (ly - sg->y0) * ny;
                    if (oc->self_shadow ? !(dot > 1e-6) : dot > -1e-6)
                        continue;               /* (selfShadow: front-facing ones; else back-facing ones) */
                }
                if (soft) {
                    /* Orient segment endpoints as (V_left, V_right) so +cross(uL, V_right - V_left) > 0 */
                    double ax = sg->x0, ay = sg->y0, bx = sg->x1, by = sg->y1;
                    double cross_chk = is_dir ? (dux * (by - ay) - duy * (bx - ax))
                                              : ((ax - lx) * (by - ly) - (ay - ly) * (bx - lx));
                    if (fabs(cross_chk) < 1e-4)
                        continue;
                    if (cross_chk < 0.0) {
                        double tx = ax, ty = ay;
                        ax = bx; ay = by; bx = tx; by = ty;
                    }
                    if (is_dir)
                        push_soft_occ_dir(lg, lt, oc, ax, ay, bx, by, dux, duy, max_len, screen_h);
                    else
                        push_soft_occ_point(lg, lt, oc, ax, ay, bx, by, lx, ly);
                } else {
                    if (is_dir)
                        extrude_edge_dir(lg, lt, sg->x0, sg->y0, sg->x1, sg->y1,
                                         dux * max_len, duy * max_len, oc->opacity, screen_h);
                    else
                        push_wedge(lg, lt, sg->x0, sg->y0, sg->x1, sg->y1, oc->opacity);
                }
            }
        }
    }
}

/* Build exact Lz step thresholds B[0..256] for a fixed light height lz in [1, 8000000]:
   for every d2 >= 0, floor((256 * lz) / floor(sqrt(d2 + lz^2))) >= k  iff  d2 <= B[k]. */
static void build_lz_bk(int32_t lz, int64_t bk[257]) {
    int64_t lz2 = (int64_t)lz * (int64_t)lz;
    int32_t num = lz * 256;
    int k;
    bk[0] = INT64_MAX;
    for (k = 1; k <= 256; k++) {
        int64_t ck = (int64_t)(num / k);
        bk[k] = (ck + 1) * (ck + 1) - 1 - lz2;
    }
}

static inline int32_t bsearch_lz(const int64_t bk[257], int64_t d2) {
    int lo = 0, hi = 256;
    while (lo < hi) {
        int mid = (lo + hi + 1) >> 1;
        if (d2 <= bk[mid])
            lo = mid;
        else
            hi = mid - 1;
    }
    return (int32_t)lo;
}

void pxl_prepare_group(PxlLitGroup *lg, int screen_w, int screen_h) {
    int i;
    pxl_init_luts();
    lg->nlights_culled = 0;
    if (lg->nlights > lg->cap_lz_bk) {
        int64_t *nbk = (int64_t *)realloc(lg->lz_bk, (size_t)lg->nlights * 257 * sizeof(int64_t));
        if (nbk != NULL) {
            lg->lz_bk = nbk;
            lg->cap_lz_bk = lg->nlights;
        }
    }
    for (i = 0; i < lg->nlights; i++) {
        PxlLight *lt = &lg->lights[i];
        if (lt->kind == PXL_LIGHT_DIR) {
            lt->bx0 = 0;
            lt->bx1 = (int16_t)(screen_w - 1);
            lt->by0 = 0;
            lt->by1 = (int16_t)(screen_h - 1);
        } else {
            int bx0 = floor_div16(lt->x4 - lt->r4);
            int bx1 = floor_div16(lt->x4 + lt->r4 + 15);
            int by0 = floor_div16(lt->y4 - lt->r4);
            int by1 = floor_div16(lt->y4 + lt->r4 + 15);
            if (bx0 < 0) bx0 = 0;
            if (by0 < 0) by0 = 0;
            if (bx1 >= screen_w) bx1 = screen_w - 1;
            if (by1 >= screen_h) by1 = screen_h - 1;
            if (bx0 > bx1 || by0 > by1 || lt->r4 <= 0) {
                lt->bx0 = 0;
                lt->bx1 = -1;
                lt->by0 = 0;
                lt->by1 = -1;
                lg->nlights_culled++;
                continue;
            }
            lt->bx0 = (int16_t)bx0;
            lt->bx1 = (int16_t)bx1;
            lt->by0 = (int16_t)by0;
            lt->by1 = (int16_t)by1;
            if (lg->lz_bk != NULL && i < lg->cap_lz_bk
                && lt->z4 >= 1 && lt->z4 <= 8000000 && lt->r4 <= 8000000) {
                int j, reused = 0;
                for (j = 0; j < i; j++) {
                    const PxlLight *prev = &lg->lights[j];
                    if (prev->kind != PXL_LIGHT_DIR && prev->bx0 <= prev->bx1
                        && prev->z4 == lt->z4 && prev->r4 <= 8000000) {
                        memcpy(lg->lz_bk + (size_t)i * 257, lg->lz_bk + (size_t)j * 257, 257 * sizeof(int64_t));
                        reused = 1;
                        break;
                    }
                }
                if (!reused)
                    build_lz_bk(lt->z4, lg->lz_bk + (size_t)i * 257);
            }
        }
        prepare_light_shadows(lg, lt, screen_w, screen_h);
    }
}

/* ---------------------------------------------------------------- per-row shadow rasterizers */

static int quad_row_span(const PxlShadowQuad *q, int yc4, int xlo, int xhi_excl, int *out_x0, int *out_x1) {
    int k, hits = 0;
    int32_t minx = 0, maxx = 0;
    for (k = 0; k < 4; k++) {
        int kn = (k + 1) & 3;
        int32_t y0 = q->vy[k], y1 = q->vy[kn];
        if ((y0 <= yc4 && y1 > yc4) || (y1 <= yc4 && y0 > yc4)) {
            int32_t x0 = q->vx[k], x1 = q->vx[kn];
            int32_t ix = x0 + (int32_t)(((int64_t)(x1 - x0) * (int64_t)(yc4 - y0)) / (int64_t)(y1 - y0));
            if (hits == 0 || ix < minx) minx = ix;
            if (hits == 0 || ix > maxx) maxx = ix;
            hits++;
        }
    }
    if (hits < 2)
        return 0;
    {
        int ix0 = floor_div16(minx + 7);
        int ix1 = floor_div16(maxx + 7);
        if (ix0 < xlo) ix0 = xlo;
        if (ix1 > xhi_excl) ix1 = xhi_excl;
        if (ix0 >= ix1)
            return 0;
        *out_x0 = ix0;
        *out_x1 = ix1;
        return 1;
    }
}

static int wedge_row_span(const PxlWedge *w, int32_t yc4, int xlo, int xhi_excl, int *out_x0, int *out_x1) {
    /* the pixels x in [xlo, xhi_excl) whose centers (16x + 8, yc4) are inside every half-plane, in exact integers */
    int64_t lo = xlo, hi = (int64_t)xhi_excl - 1;
    int k;
    for (k = 0; k < w->nhp; k++) {
        const PxlHalfPlane *h = &w->hp[k];
        int64_t a = h->a, kk = (int64_t)h->b * ((int64_t)yc4 - h->oy4);
        /* a * (X4 - ox4) + kk >= 0 */
        if (a == 0) {
            if (kk < 0)
                return 0;
        } else if (a > 0) {
            int64_t xm = cdiv64((int64_t)h->ox4 + cdiv64(-kk, a) - 8, 16);
            if (xm > lo)
                lo = xm;
        } else {
            int64_t xm = fdiv64((int64_t)h->ox4 + fdiv64(kk, -a) - 8, 16);
            if (xm < hi)
                hi = xm;
        }
        if (lo > hi)
            return 0;
    }
    *out_x0 = (int)lo;
    *out_x1 = (int)(hi + 1);
    return 1;
}

static void wedge_dda_init(PxlWedgeDDA *d, const PxlWedge *w, int y_start) {
    int32_t yc4 = y_start * 16 + 8;
    int k;
    d->y0 = w->y0;
    d->y1 = w->y1;
    d->next_y = (int16_t)y_start;
    d->nhp = (uint8_t)w->nhp;
    d->opacity = w->opacity;
    for (k = 0; k < w->nhp; k++) {
        const PxlHalfPlane *h = &w->hp[k];
        int64_t a = h->a, b = h->b;
        PxlHpDDA *hd = &d->hp[k];
        if (a == 0) {
            hd->sign = 0;
            hd->q = b * ((int64_t)yc4 - h->oy4);
            hd->dq = 16 * b;
            hd->r = hd->dr = hd->D = 0;
        } else if (a > 0) {
            int64_t D = 16 * a;
            int64_t N = a * ((int64_t)h->ox4 - 8) - b * ((int64_t)yc4 - h->oy4);
            int64_t M = N + D - 1;
            int64_t q = fdiv64(M, D);
            int64_t dq = fdiv64(-b, a);
            hd->sign = 1;
            hd->q = q;
            hd->r = M - q * D;
            hd->dq = dq;
            hd->dr = 16 * (-b - dq * a);
            hd->D = D;
        } else {
            int64_t ad = -a, D = 16 * ad;
            int64_t N = ad * ((int64_t)h->ox4 - 8) + b * ((int64_t)yc4 - h->oy4);
            int64_t q = fdiv64(N, D);
            int64_t dq = fdiv64(b, ad);
            hd->sign = -1;
            hd->q = q;
            hd->r = N - q * D;
            hd->dq = dq;
            hd->dr = 16 * (b - dq * ad);
            hd->D = D;
        }
    }
}

/* Pure 64-bit conservative test: returns 0 iff a wedge's half-planes guarantee ZERO pixel centers
   inside [px_min4, px_max4] x [py_min4, py_max4] (28.4 fixed-point). 100% bit-exact with wedge_row_span. */
static inline int wedge_hits_box(const PxlWedge *w, int32_t px_min4, int32_t px_max4,
                                 int32_t py_min4, int32_t py_max4) {
    int k;
    for (k = 0; k < w->nhp; k++) {
        const PxlHalfPlane *hp = &w->hp[k];
        int64_t cx = (hp->a >= 0) ? px_max4 : px_min4;
        int64_t cy = (hp->b >= 0) ? py_max4 : py_min4;
        if ((int64_t)hp->a * (cx - hp->ox4) + (int64_t)hp->b * (cy - hp->oy4) < 0)
            return 0;
    }
    return 1;
}

static inline int quad_hits_x(const PxlShadowQuad *q, int32_t px_min4, int32_t px_max4) {
    int32_t mn = q->vx[0], mx = q->vx[0];
    int k;
    for (k = 1; k < 4; k++) {
        if (q->vx[k] < mn) mn = q->vx[k];
        if (q->vx[k] > mx) mx = q->vx[k];
    }
    return !(mx < px_min4 || mn > px_max4);
}

static inline int wedge_dda_row(PxlWedgeDDA *d, int Y, int xlo, int xhi_excl, int *out_x0, int *out_x1) {
    int64_t lo = xlo, hi = (int64_t)xhi_excl - 1;
    int k, miss = 0;
    while (d->next_y < Y) {
        for (k = 0; k < (int)d->nhp; k++) {
            PxlHpDDA *h = &d->hp[k];
            h->q += h->dq;
            if (h->sign != 0) {
                h->r += h->dr;
                if (h->r >= h->D) { h->r -= h->D; h->q++; }
            }
        }
        d->next_y++;
    }
    for (k = 0; k < (int)d->nhp; k++) {
        PxlHpDDA *h = &d->hp[k];
        if (h->sign == 0) {
            if (h->q < 0) miss = 1;
            h->q += h->dq;
        } else {
            if (h->sign > 0) {
                if (h->q > lo) lo = h->q;
            } else {
                if (h->q < hi) hi = h->q;
            }
            h->q += h->dq;
            h->r += h->dr;
            if (h->r >= h->D) { h->r -= h->D; h->q++; }
        }
    }
    d->next_y = (int16_t)(Y + 1);
    if (miss || lo > hi)
        return 0;
    *out_x0 = (int)lo;
    *out_x1 = (int)(hi + 1);
    return 1;
}

static void raster_hard_shadows_row(const PxlLitGroup *lg, const PxlLight *lt, PxlBandBuf *buf, int Y,
                                    int xlo, int xhi_excl, uint8_t *sh_row,
                                    PxlWedgeDDA *wdda, int wdda_n) {
    int k, nsp = 0, yc4 = Y * 16 + 8;
    PxlSpan *sp = buf->spans;
    if (wdda != NULL) {
        for (k = 0; k < wdda_n; k++) {
            PxlWedgeDDA *d = &wdda[k];
            int sx0, sx1;
            if (Y < d->y0 || Y > d->y1)
                continue;
            if (wedge_dda_row(d, Y, xlo, xhi_excl, &sx0, &sx1)) {
                if (d->opacity < 255) {
                    uint8_t keep = (uint8_t)(255 - d->opacity);
                    int x;
                    for (x = sx0; x < sx1; x++)
                        if (keep < sh_row[x])
                            sh_row[x] = keep;
                } else if (nsp < buf->capspans) {
                    sp[nsp].x0 = (int16_t)sx0;
                    sp[nsp].x1 = (int16_t)sx1;
                    sp[nsp].opacity = 255;
                    nsp++;
                }
            }
        }
    } else {
        int nall = lt->quad_count + lt->wedge_count;
        for (k = 0; k < nall; k++) {
            /* a light has DirLight quads or point / spot wedges */
            int sx0, sx1, hit;
            uint8_t opacity;
            if (k < lt->quad_count) {
                const PxlShadowQuad *q = &lg->quads[lt->quad_first + k];
                if (Y < q->y0 || Y > q->y1)
                    continue;
                hit = quad_row_span(q, yc4, xlo, xhi_excl, &sx0, &sx1);
                opacity = q->opacity;
            } else {
                const PxlWedge *w = &lg->wedges[lt->wedge_first + (k - lt->quad_count)];
                if (Y < w->y0 || Y > w->y1)
                    continue;
                hit = wedge_row_span(w, yc4, xlo, xhi_excl, &sx0, &sx1);
                opacity = w->opacity;
            }
            if (hit) {
                if (opacity < 255) {
                    /* Partial-opacity spans applied with min(vis, 255 - opacity) directly */
                    uint8_t keep = (uint8_t)(255 - opacity);
                    int x;
                    for (x = sx0; x < sx1; x++)
                        if (keep < sh_row[x])
                            sh_row[x] = keep;
                } else if (nsp < buf->capspans) {
                    sp[nsp].x0 = (int16_t)sx0;
                    sp[nsp].x1 = (int16_t)sx1;
                    sp[nsp].opacity = 255;
                    nsp++;
                }
            }
        }
    }
    if (nsp == 0)
        return;
    /* Deterministic insertion sort by x0, then merge overlapping spans -> single memset per run */
    for (k = 1; k < nsp; k++) {
        PxlSpan key = sp[k];
        int j = k - 1;
        while (j >= 0 && sp[j].x0 > key.x0) {
            sp[j + 1] = sp[j];
            j--;
        }
        sp[j + 1] = key;
    }
    {
        int cur0 = sp[0].x0, cur1 = sp[0].x1;
        for (k = 1; k < nsp; k++) {
            if (sp[k].x0 <= cur1) {
                if (sp[k].x1 > cur1)
                    cur1 = sp[k].x1;
            } else {
                memset(sh_row + cur0, 0, (size_t)(cur1 - cur0));
                cur0 = sp[k].x0;
                cur1 = sp[k].x1;
            }
        }
        memset(sh_row + cur0, 0, (size_t)(cur1 - cur0));
    }
}

static inline int point_in_soft_body(const PxlSoftOcc *so, int32_t px4, int32_t py4) {
    PXL_CNT(PXL_CNT_SOFT_BODY, 1);
    if (px4 < so->bx0_4 || px4 > so->bx1_4 || py4 < so->by0_4 || py4 > so->by1_4)
        return 0;
    if (so->is_circle) {
        int64_t dx = px4 - so->cx4, dy = py4 - so->cy4;
        return dx * dx + dy * dy < (int64_t)so->cr4 * (int64_t)so->cr4;
    }
    if (so->hull_n >= 3) {
        int k;
        for (k = 0; k < so->hull_n; k++) {
            int kn = (k + 1 < so->hull_n) ? (k + 1) : 0;
            int64_t ex = so->hull_x4[kn] - so->hull_x4[k], ey = so->hull_y4[kn] - so->hull_y4[k];
            int64_t cross = (px4 - so->hull_x4[k]) * ey - (py4 - so->hull_y4[k]) * ex;
            if (cross > 0)                      /* outside outward normal of positive-area polygon */
                return 0;
        }
        return 1;
    }
    return 0;
}

/* Exact pixel interval [out_b0, out_b1) within [x0, x1) where point_in_soft_body(so, x*16+8, yc4) == 1.
   Returns 1 if non-empty, 0 if no pixel in [x0, x1) lies inside the body. Pure 64-bit integer algebra,
   bit-exact with point_in_soft_body for circles, arbitrary convex hulls (CW/CCW), and negative coords. */
static inline int soft_body_row_span(const PxlSoftOcc *so, int32_t yc4, int x0, int x1,
                                     int *out_b0, int *out_b1) {
    int64_t lo, hi, bx0_px, bx1_px;
    if (x0 >= x1 || yc4 < so->by0_4 || yc4 > so->by1_4)
        return 0;
    bx0_px = cdiv64((int64_t)so->bx0_4 - 8, 16);
    bx1_px = fdiv64((int64_t)so->bx1_4 - 8, 16) + 1;
    lo = x0 > bx0_px ? x0 : bx0_px;
    hi = x1 < bx1_px ? x1 : bx1_px;
    if (lo >= hi)
        return 0;
    if (so->is_circle) {
        int64_t dy = (int64_t)yc4 - so->cy4;
        int64_t rem = (int64_t)so->cr4 * (int64_t)so->cr4 - dy * dy;
        int64_t dxm, c0, c1;
        if (rem <= 0)
            return 0;
        dxm = (int64_t)isqrt64_in((uint64_t)(rem - 1));
        c0 = cdiv64((int64_t)so->cx4 - dxm - 8, 16);
        c1 = fdiv64((int64_t)so->cx4 + dxm - 8, 16) + 1;
        if (c0 > lo) lo = c0;
        if (c1 < hi) hi = c1;
        if (lo >= hi)
            return 0;
        *out_b0 = (int)lo;
        *out_b1 = (int)hi;
        return 1;
    }
    if (so->hull_n >= 3) {
        int k;
        for (k = 0; k < so->hull_n; k++) {
            int kn = (k + 1 < so->hull_n) ? (k + 1) : 0;
            int64_t hx = so->hull_x4[k], hy = so->hull_y4[k];
            int64_t ex = so->hull_x4[kn] - hx, ey = so->hull_y4[kn] - hy;
            int64_t rhs = ((int64_t)yc4 - hy) * ex + (hx - 8) * ey;
            if (ey == 0) {
                if (rhs < 0)
                    return 0;
            } else if (ey > 0) {
                int64_t xmax_excl = fdiv64(rhs, 16 * ey) + 1;
                if (xmax_excl < hi)
                    hi = xmax_excl;
            } else {
                int64_t xmin = cdiv64(-rhs, -16 * ey);
                if (xmin > lo)
                    lo = xmin;
            }
            if (lo >= hi)
                return 0;
        }
        *out_b0 = (int)lo;
        *out_b1 = (int)hi;
        return 1;
    }
    return 0;
}

static inline int64_t iabs64(int64_t v) { return v < 0 ? -v : v; }

/* Clip half-open index interval [*lo, *hi) to indices i where v0 + i * step >= rhs.
   Checks both endpoints first so intervals already inside or outside require zero divisions. */
static inline void clip_affine_ge(int64_t v0, int64_t step, int64_t rhs, int *lo, int *hi) {
    int64_t v_lo, v_hi;
    if (*lo >= *hi)
        return;
    v_lo = v0 + (int64_t)(*lo) * step;
    v_hi = v0 + (int64_t)(*hi - 1) * step;
    if (v_lo >= rhs && v_hi >= rhs)
        return;
    if (v_lo < rhs && v_hi < rhs) {
        *lo = *hi;
        return;
    }
    if (step > 0) {
        int64_t imin = cdiv64(rhs - v0, step);
        if (imin > *lo)
            *lo = (imin >= *hi) ? *hi : (int)imin;
    } else {
        int64_t imax_excl = fdiv64(v0 - rhs, -step) + 1;
        if (imax_excl < *hi)
            *hi = (imax_excl <= *lo) ? *lo : (int)imax_excl;
    }
}

static inline void clip_affine_le(int64_t v0, int64_t step, int64_t rhs, int *lo, int *hi) {
    clip_affine_ge(-v0, -step, -rhs, lo, hi);
}

/* Fill exact inner umbra span [x0, x1) where rL == 256, rR == 256, and no finite-dir fade applies:
   vis = 255 - opacity, skipping the exact body row interval [b0, b1) when selfShadow == false. */
static inline void fill_soft_umbra_span(const PxlSoftOcc *so, int yc4, int x0, int x1, int check_body,
                                        uint8_t *sh_row) {
    uint8_t keep;
    int x, b0 = 0, b1 = 0;
    if (x0 >= x1)
        return;
    PXL_CNT(PXL_CNT_SOFT_UMBRA, x1 - x0);
    keep = (uint8_t)(255 - so->opacity);
    if (!check_body || !soft_body_row_span(so, yc4, x0, x1, &b0, &b1)) {
        if (keep == 0) {
            memset(sh_row + x0, 0, (size_t)(x1 - x0));
        } else {
            for (x = x0; x < x1; x++)
                if (keep < sh_row[x])
                    sh_row[x] = keep;
        }
        return;
    }
    if (x0 < b0) {
        if (keep == 0)
            memset(sh_row + x0, 0, (size_t)(b0 - x0));
        else
            for (x = x0; x < b0; x++)
                if (keep < sh_row[x])
                    sh_row[x] = keep;
    }
    if (b1 < x1) {
        if (keep == 0)
            memset(sh_row + b1, 0, (size_t)(x1 - b1));
        else
            for (x = b1; x < x1; x++)
                if (keep < sh_row[x])
                    sh_row[x] = keep;
    }
}

static inline void shrink_nz(const uint8_t *sh_row, int *nz0, int *nz1) {
    int a = *nz0, b = *nz1;
    while (a < b && sh_row[a] == 0)
        a++;
    while (b > a && sh_row[b - 1] == 0)
        b--;
    *nz0 = a;
    *nz1 = b;
}

static PXL_NOINLINE int soft_ratio_slow(int64_t sd, int64_t w) {
    int r = (w < 16777215) ? (128 + ((int32_t)sd * 128) / (int32_t)w)
                           : (int)(128 + (sd * 128) / w);
    return clamp_i(r, 0, 256);
}

/* The caller has already rejected sd <= -w. */
static inline uint32_t soft_ratio(int64_t sd, int64_t w) {
    if (sd >= w)
        return 256u;
    if (w <= PXL_SOFT_RCP_MAX) {
        uint32_t mag = (uint32_t)(sd >= 0 ? sd : -sd);
        uint32_t q = (uint32_t)(((uint64_t)mag * soft_rcp[w]) >> 25);
        return sd >= 0 ? 128u + q : 128u - q;
    }
    return (uint32_t)soft_ratio_slow(sd, w);
}

/* Bound the two monotone quantities separately, including both floors. Matching
   endpoints alone would be insufficient: the rounded difference can dip inside.
   k is positive, so the greatest t gives the widest penumbra. */
static inline int soft_side_full(int64_t sd, int64_t ds, int64_t t, int64_t dt, int64_t k, int n) {
    int64_t min_sd = (sd + (ds < 0 ? n * ds : 0)) >> 16;
    int64_t max_t = (t + (dt > 0 ? n * dt : 0)) >> 16;
    return min_sd >= 4 && (max_t <= 0 || min_sd >= ((max_t * k) >> 16));
}

static PXL_NOINLINE void raster_soft_one_side(int x, int end, int64_t sd, int64_t ds, int64_t t, int64_t dt,
                                              int64_t k, uint32_t opacity, uint8_t *row) {
    PXL_CNT(PXL_CNT_SOFT_ONE_SIDE_PX, end - x);
#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2
    if (simd_avx2 && end - x >= 8) {
        int done = pxl_raster_soft_one_side_avx2(x, end, sd, ds, t, dt, k, opacity, soft_rcp, row);
        if (done > 0) {
            PXL_CNT(PXL_CNT_SOFT_PEN, done);
            PXL_CNT(PXL_CNT_SOFT_AVX_PX, done);
            x += done;
            sd += (int64_t)done * ds;
            t += (int64_t)done * dt;
        }
    }
#endif
    for (; x < end; x++, sd += ds, t += dt) {
        int64_t z, w;
        uint32_t vis;
        if (!row[x]) continue;
        PXL_CNT(PXL_CNT_SOFT_PEN, 1);
        z = sd >> 16;
        w = t > 0 ? ((t >> 16) * k) >> 16 : 0;
        if (w < 4) w = 4;
        if (z <= -w) continue;
        /* The other edge contributes exactly 256 to the original product. */
        vis = 255u - ((soft_ratio(z, w) * opacity) >> 8);
        if (vis < row[x]) row[x] = (uint8_t)vis;
    }
}

/* Low-register-pressure fast path for penumbra pixels with !check_body and !do_fade (~87% of soft shadow work):
   keeps all live affine cursors in GPRs and moves rare w > 4096 divisions out of line. */
static PXL_NOINLINE void raster_soft_penumbra_fast(int x, int x_end,
                                                   int64_t tL_num, int64_t tL_step,
                                                   int64_t tR_num, int64_t tR_step,
                                                   int64_t sdL_num, int64_t sdL_step,
                                                   int64_t sdR_num, int64_t sdR_step,
                                                   int64_t kL, int64_t kR, uint8_t opacity,
                                                   uint8_t *sh_row) {
    int n = x_end - x - 1;
    if (n >= 12) {
        /* Right edge uses -floor(sdR/65536) = floor((65535-sdR)/65536). */
        if (soft_side_full(sdL_num, sdL_step, tL_num, tL_step, kL, n)) {
            raster_soft_one_side(x, x_end, 65535 - sdR_num, -sdR_step, tR_num, tR_step, kR, opacity, sh_row);
            return;
        }
        if (soft_side_full(65535 - sdR_num, -sdR_step, tR_num, tR_step, kR, n)) {
            raster_soft_one_side(x, x_end, sdL_num, sdL_step, tL_num, tL_step, kL, opacity, sh_row);
            return;
        }
    }
#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2
    if (simd_avx2 && x_end - x >= 8) {
        int done = pxl_raster_soft_penumbra_fast_avx2(x, x_end, tL_num, tL_step, tR_num, tR_step,
                                                      sdL_num, sdL_step, sdR_num, sdR_step,
                                                      kL, kR, opacity, soft_rcp, sh_row);
        if (done > 0) {
            PXL_CNT(PXL_CNT_SOFT_PEN, done);
            PXL_CNT(PXL_CNT_SOFT_AVX_PX, done);
            x += done;
            tL_num += (int64_t)done * tL_step;
            tR_num += (int64_t)done * tR_step;
            sdL_num += (int64_t)done * sdL_step;
            sdR_num += (int64_t)done * sdR_step;
        }
    }
#endif
    while (x < x_end) {
        int64_t tL, wL, sdL;
        if (sh_row[x] == 0) {
            int x0_skip = x;
            x++;
            while (x < x_end && sh_row[x] == 0)
                x++;
            if (x >= x_end)
                break;
            {
                int64_t skip = (int64_t)(x - x0_skip);
                tL_num += skip * tL_step;
                tR_num += skip * tR_step;
                sdL_num += skip * sdL_step;
                sdR_num += skip * sdR_step;
            }
        }
        PXL_CNT(PXL_CNT_SOFT_PEN, 1);
        tL = tL_num >> 16;
        if (tL < 0) tL = 0;
        wL = (tL * kL) >> 16;
        if (wL < 4) wL = 4;
        sdL = sdL_num >> 16;
        if (sdL > -wL) {
            int64_t tR = tR_num >> 16;
            int64_t wR, sdR;
            if (tR < 0) tR = 0;
            wR = (tR * kR) >> 16;
            if (wR < 4) wR = 4;
            sdR = -(sdR_num >> 16);
            if (sdR > -wR) {
                uint32_t rL, rR, occ, vis;
                rL = soft_ratio(sdL, wL);
                rR = soft_ratio(sdR, wR);
                occ = (rL * rR * (uint32_t)opacity) >> 16;
                if (occ > 255u) occ = 255u;
                vis = 255u - occ;
                if (vis < sh_row[x])
                    sh_row[x] = (uint8_t)vis;
            }
        }
        x++;
        tL_num += tL_step;
        tR_num += tR_step;
        sdL_num += sdL_step;
        sdR_num += sdR_step;
    }
}

static PXL_NOINLINE void raster_soft_penumbra_slow(const PxlSoftOcc *so, int yc4, int ox0, int s0, int s1,
                                                   int check_body, int64_t fade_w,
                                                   int64_t near_num0, int64_t near_step,
                                                   int64_t tL_num0, int64_t tL_step, int64_t tR_num0, int64_t tR_step,
                                                   int64_t sdL_num0, int64_t sdL_step, int64_t sdR_num0, int64_t sdR_step,
                                                   uint8_t *sh_row) {
    int x = ox0 + s0, x_end = ox0 + s1;
    int32_t px4, kL, kR;
    int64_t near_num, tL_num, tR_num, sdL_num, sdR_num;
    uint8_t opacity;
    int do_fade = (fade_w > 4);
    while (x < x_end && sh_row[x] == 0)
        x++;
    while (x_end > x && sh_row[x_end - 1] == 0)
        x_end--;
    if (x >= x_end)
        return;
    s0 = x - ox0;
    px4 = x * 16 + 8;
    near_num = do_fade ? (near_num0 + (int64_t)s0 * near_step) : 0;
    tL_num = tL_num0 + (int64_t)s0 * tL_step;
    tR_num = tR_num0 + (int64_t)s0 * tR_step;
    sdL_num = sdL_num0 + (int64_t)s0 * sdL_step;
    sdR_num = sdR_num0 + (int64_t)s0 * sdR_step;
    kL = so->k_left16;
    kR = so->k_right16;
    opacity = so->opacity;
    while (x < x_end) {
        int64_t tL, tR, sdL, sdR, wL, wR;
        int rL, rR, occ, vis;
        if (sh_row[x] == 0) {
            int x0_skip = x;
            x++;
            while (x < x_end && sh_row[x] == 0)
                x++;
            if (x >= x_end)
                break;
            {
                int64_t skip = (int64_t)(x - x0_skip);
                px4 += (int32_t)(skip * 16);
                if (do_fade)
                    near_num += skip * near_step;
                tL_num += skip * tL_step;
                tR_num += skip * tR_step;
                sdL_num += skip * sdL_step;
                sdR_num += skip * sdR_step;
            }
        }
        PXL_CNT(PXL_CNT_SOFT_PEN, 1);
        if (!check_body || !point_in_soft_body(so, px4, yc4)) {
            tL = tL_num >> 16;
            tR = tR_num >> 16;
            if (tL < 0) tL = 0;
            if (tR < 0) tR = 0;
            sdL = sdL_num >> 16;
            sdR = -(sdR_num >> 16);
            wL = (tL * kL) >> 16;
            wR = (tR * kR) >> 16;
            if (wL < 4) wL = 4;
            if (wR < 4) wR = 4;
            if (sdL > -wL && sdR > -wR) {
                if (sdL >= wL) {
                    rL = 256;
                } else if (wL <= PXL_SOFT_RCP_MAX) {
                    uint32_t asd = (uint32_t)(sdL >= 0 ? sdL : -sdL);
                    int q = (int)(((uint64_t)(asd << 7) * soft_rcp[wL]) >> 32);
                    rL = sdL >= 0 ? (128 + q) : (128 - q);
                } else {
                    rL = soft_ratio_slow(sdL, wL);
                }
                if (sdR >= wR) {
                    rR = 256;
                } else if (wR <= PXL_SOFT_RCP_MAX) {
                    uint32_t asd = (uint32_t)(sdR >= 0 ? sdR : -sdR);
                    int q = (int)(((uint64_t)(asd << 7) * soft_rcp[wR]) >> 32);
                    rR = sdR >= 0 ? (128 + q) : (128 - q);
                } else {
                    rR = soft_ratio_slow(sdR, wR);
                }
                rL = clamp_i(rL, 0, 256);
                rR = clamp_i(rR, 0, 256);
                if (do_fade) {
                    int64_t tail = so->max_dist4 - (near_num >> 16);
                    if (tail < fade_w) {
                        int rf = clamp_i((int)((tail * 256) / fade_w), 0, 256);
                        rL = (rL * rf) >> 8;
                    }
                }
                occ = (int)(((int64_t)rL * rR * opacity) >> 16);
                if (occ > 255) occ = 255;
                vis = 255 - occ;
                if (vis < sh_row[x])
                    sh_row[x] = (uint8_t)vis;
            }
        }
        x++;
        px4 += 16;
        if (do_fade)
            near_num += near_step;
        tL_num += tL_step;
        tR_num += tR_step;
        sdL_num += sdL_step;
        sdR_num += sdR_step;
    }
}

/* Exact per-pixel penumbra rasterizer over relative indices [s0, s1) within [ox0, ox1).
   Precondition: near_d > 0 and (if finite dir) near_d <= max_dist4 already clipped; wumbra already memset 0. */
static inline void raster_soft_penumbra_span(const PxlSoftOcc *so, int yc4, int ox0, int s0, int s1,
                                             int check_body, int64_t fade_w,
                                             int64_t near_num0, int64_t near_step,
                                             int64_t tL_num0, int64_t tL_step, int64_t tR_num0, int64_t tR_step,
                                             int64_t sdL_num0, int64_t sdL_step, int64_t sdR_num0, int64_t sdR_step,
                                             uint8_t *sh_row) {
    int x, x_end;
    int do_fade = (fade_w > 4);
    int seg_x0[2], seg_x1[2], nseg = 0, seg;
    if (s0 >= s1)
        return;
    x = ox0 + s0;
    x_end = ox0 + s1;
    /* Trim leading & trailing zero pixels before setting up accumulators */
    while (x < x_end && sh_row[x] == 0)
        x++;
    while (x_end > x && sh_row[x_end - 1] == 0)
        x_end--;
    if (x >= x_end)
        return;
    if (plain_on) {
        PXL_CNT(PXL_CNT_SOFT_SPANS, 1);
        raster_soft_penumbra_slow(so, yc4, ox0, x - ox0, x_end - ox0, check_body, fade_w,
                                  near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                  sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
        return;
    }
    if (check_body) {
        int b0 = 0, b1 = 0;
        PXL_CNT(PXL_CNT_SOFT_BODY_SPANS, 1);
        if (soft_body_row_span(so, yc4, x, x_end, &b0, &b1)) {
            if (x < b0) { seg_x0[nseg] = x; seg_x1[nseg++] = b0; }
            if (b1 < x_end) { seg_x0[nseg] = b1; seg_x1[nseg++] = x_end; }
        } else {
            seg_x0[0] = x; seg_x1[0] = x_end; nseg = 1;
        }
    } else {
        seg_x0[0] = x; seg_x1[0] = x_end; nseg = 1;
    }
    for (seg = 0; seg < nseg; seg++) {
        int a = seg_x0[seg], b = seg_x1[seg];
        if (nseg > 1) {
            while (a < b && sh_row[a] == 0) a++;
            while (b > a && sh_row[b - 1] == 0) b--;
            if (a >= b) continue;
        }
        if (do_fade) {
            /* Split non-fade sub-span (tail >= fade_w) into fast/AVX2 path; keep only the fade tail on slow path. */
            int64_t nofade_lim = (int64_t)(so->max_dist4 - fade_w) * 65536ll + 65535ll;
            int rs0 = a - ox0, rs1 = b - ox0;
            int nf0 = rs0, nf1 = rs1;
            PXL_CNT(PXL_CNT_SOFT_FADE_SPANS, 1);
            clip_affine_le(near_num0, near_step, nofade_lim, &nf0, &nf1);
            if (nf0 < nf1) {
                int fa = ox0 + nf0, fb = ox0 + nf1;
                while (fa < fb && sh_row[fa] == 0) fa++;
                while (fb > fa && sh_row[fb - 1] == 0) fb--;
                if (fa < fb) {
                    int fs0 = fa - ox0;
                    PXL_CNT(PXL_CNT_SOFT_SPANS, 1);
                    if (fb - fa < 8)
                        PXL_CNT(PXL_CNT_SOFT_SPAN_LT8, 1);
                    raster_soft_penumbra_fast(fa, fb,
                                              tL_num0 + (int64_t)fs0 * tL_step, tL_step,
                                              tR_num0 + (int64_t)fs0 * tR_step, tR_step,
                                              sdL_num0 + (int64_t)fs0 * sdL_step, sdL_step,
                                              sdR_num0 + (int64_t)fs0 * sdR_step, sdR_step,
                                              so->k_left16, so->k_right16, so->opacity, sh_row);
                }
                if (rs0 < nf0) {
                    PXL_CNT(PXL_CNT_SOFT_SPANS, 1);
                    raster_soft_penumbra_slow(so, yc4, ox0, rs0, nf0, 0, fade_w,
                                              near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                              sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
                }
                if (nf1 < rs1) {
                    PXL_CNT(PXL_CNT_SOFT_SPANS, 1);
                    raster_soft_penumbra_slow(so, yc4, ox0, nf1, rs1, 0, fade_w,
                                              near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                              sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
                }
            } else {
                PXL_CNT(PXL_CNT_SOFT_SPANS, 1);
                raster_soft_penumbra_slow(so, yc4, ox0, rs0, rs1, 0, fade_w,
                                          near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                          sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
            }
        } else {
            int fs0 = a - ox0;
            PXL_CNT(PXL_CNT_SOFT_SPANS, 1);
            if (b - a < 8)
                PXL_CNT(PXL_CNT_SOFT_SPAN_LT8, 1);
            raster_soft_penumbra_fast(a, b,
                                      tL_num0 + (int64_t)fs0 * tL_step, tL_step,
                                      tR_num0 + (int64_t)fs0 * tR_step, tR_step,
                                      sdL_num0 + (int64_t)fs0 * sdL_step, sdL_step,
                                      sdR_num0 + (int64_t)fs0 * sdR_step, sdR_step,
                                      so->k_left16, so->k_right16, so->opacity, sh_row);
        }
    }
}

static void raster_soft_shadows_row(const PxlLitGroup *lg, const PxlLight *lt, int Y, int xlo, int xhi_excl,
                                    uint8_t *sh_row, const uint16_t *act_idx, int act_n, PxlWedgeDDA *swdda) {
    int k, yc4 = Y * 16 + 8;
    int count = act_idx != NULL ? act_n : lt->soft_count;
    int nz0 = xlo, nz1 = xhi_excl;
    if (nz0 < nz1 && (sh_row[nz0] == 0 || sh_row[nz1 - 1] == 0))
        shrink_nz(sh_row, &nz0, &nz1);
    for (k = 0; k < count && nz0 < nz1; k++) {
        const PxlSoftOcc *so = &lg->softs[lt->soft_first + (act_idx != NULL ? (int)act_idx[k] : k)];
        int ox0, ox1, ux0 = 0, ux1 = 0, has_u = 0;
        if (so->is_dir) {
            if (Y < so->outer.y0 || Y > so->outer.y1)
                continue;
            PXL_CNT(PXL_CNT_SOFT_DDA_TRY, 1);
            if (!quad_row_span(&so->outer, yc4, nz0, nz1, &ox0, &ox1)) {
                PXL_CNT(PXL_CNT_SOFT_DDA_MISS, 1);
                continue;
            }
        } else {
            if (Y < so->wouter.y0 || Y > so->wouter.y1)
                continue;
            PXL_CNT(PXL_CNT_SOFT_DDA_TRY, 1);
            if (swdda != NULL) {
                if (!wedge_dda_row(&swdda[k * 2], Y, nz0, nz1, &ox0, &ox1)) {
                    PXL_CNT(PXL_CNT_SOFT_DDA_MISS, 1);
                    continue;
                }
            } else {
                if (!wedge_row_span(&so->wouter, yc4, nz0, nz1, &ox0, &ox1)) {
                    PXL_CNT(PXL_CNT_SOFT_DDA_MISS, 1);
                    continue;
                }
            }
        }
        if (so->has_umbra && Y >= so->wumbra.y0 && Y <= so->wumbra.y1 && so->opacity == 255) {
            if (swdda != NULL)
                has_u = wedge_dda_row(&swdda[k * 2 + 1], Y, ox0, ox1, &ux0, &ux1);
            else
                has_u = wedge_row_span(&so->wumbra, yc4, ox0, ox1, &ux0, &ux1);
        }
        PXL_CNT(PXL_CNT_SOFT_OUTER, ox1 - ox0);
        if (has_u && ux0 < ux1) {
            PXL_CNT(PXL_CNT_SOFT_UMBRA, ux1 - ux0);
            memset(sh_row + ux0, 0, (size_t)(ux1 - ux0));
            if (ux0 <= nz0 || ux1 >= nz1)
                shrink_nz(sh_row, &nz0, &nz1);
            if (ux0 <= ox0 && ux1 >= ox1)
                continue;                       /* entire outer span covered by wumbra */
        }
        {
            int len = ox1 - ox0;
            int32_t px4 = ox0 * 16 + 8;
            int32_t dLy = yc4 - so->vly4;
            int32_t dRy = yc4 - so->vry4;
            int64_t near_num0 = (int64_t)(px4 - so->near_ax4) * so->near_nx16
                              + (int64_t)(yc4 - so->near_ay4) * so->near_ny16;
            int64_t near_step = (int64_t)16 * so->near_nx16;
            int64_t tL_num0 = (int64_t)(px4 - so->vlx4) * so->ulx16 + (int64_t)dLy * so->uly16;
            int64_t tL_step = (int64_t)16 * so->ulx16;
            int64_t tR_num0 = (int64_t)(px4 - so->vrx4) * so->urx16 + (int64_t)dRy * so->ury16;
            int64_t tR_step = (int64_t)16 * so->urx16;
            int64_t sdL_num0 = (int64_t)so->ulx16 * dLy - (int64_t)so->uly16 * (px4 - so->vlx4);
            int64_t sdL_step = -(int64_t)16 * so->uly16;
            int64_t sdR_num0 = (int64_t)so->urx16 * dRy - (int64_t)so->ury16 * (px4 - so->vrx4);
            int64_t sdR_step = -(int64_t)16 * so->ury16;
            int check_body = !so->self_shadow && (so->is_circle || so->hull_n >= 3)
                          && yc4 >= so->by0_4 && yc4 <= so->by1_4;
            int64_t fade_w = (so->is_dir && so->max_dist4 > 0)
                           ? (((int64_t)so->max_dist4 * so->k_left16) >> 16) : 0;
            int c0 = 0, c1 = len;
            /* Opt E: exact affine clip on near_d > 0 and (if finite dir) near_d <= max_dist4 (0 divs on 99% of spans) */
            clip_affine_ge(near_num0, near_step, 65536ll, &c0, &c1);
            if (so->is_dir && so->max_dist4 > 0)
                clip_affine_le(near_num0, near_step, ((int64_t)so->max_dist4 << 16) + 65535ll, &c0, &c1);
            if (c0 >= c1)
                continue;
            if (has_u && ux0 < ux1) {
                /* Opt B: wumbra already memset [ux0, ux1) to 0 -> split around it directly with zero extra clipping */
                int u0_rel = ux0 - ox0, u1_rel = ux1 - ox0;
                int left_end = u0_rel < c1 ? u0_rel : c1;
                int right_start = u1_rel > c0 ? u1_rel : c0;
                if (c0 < left_end)
                    raster_soft_penumbra_span(so, yc4, ox0, c0, left_end, check_body, fade_w,
                                              near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                              sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
                if (right_start < c1)
                    raster_soft_penumbra_span(so, yc4, ox0, right_start, c1, check_body, fade_w,
                                              near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                              sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
            } else {
                /* Opt D: only when !has_u (selfShadow=false / opacity<255 / DirLight) and wide span,
                   solve exact inner umbra [u0, u1) so full umbra uses memset(0) or tight min-loop.
                   With AVX2 active, soft_ratio_8x skips gather on full-umbra blocks without 64-bit divisions,
                   so the optimal crossover shifts from 32px (scalar) to 128px (AVX2). */
                int u0 = c0, u1 = c0;
#ifdef PXL_OPT_D_MIN_SPAN
                int opt_d_min = PXL_OPT_D_MIN_SPAN;
#else
                int opt_d_min = simd_avx2 ? 128 : 32;
#endif
                if (c1 - c0 > opt_d_min) {
                    int64_t kL = so->k_left16, kR = so->k_right16;
                    PXL_CNT(PXL_CNT_SOFT_OPT_D_TRY, 1);
                    if (kL <= 1048576ll && kR <= 1048576ll
                        && iabs64(tL_num0) < (1ll << 41) && iabs64(tR_num0) < (1ll << 41)
                        && iabs64(sdL_num0) < (1ll << 41) && iabs64(sdR_num0) < (1ll << 41)
                        && iabs64(tL_num0 + (int64_t)len * tL_step) < (1ll << 41)
                        && iabs64(tR_num0 + (int64_t)len * tR_step) < (1ll << 41)
                        && iabs64(sdL_num0 + (int64_t)len * sdL_step) < (1ll << 41)
                        && iabs64(sdR_num0 + (int64_t)len * sdR_step) < (1ll << 41)) {
                        u0 = c0;
                        u1 = c1;
                        clip_affine_ge(sdL_num0, sdL_step, 4ll * 65536ll, &u0, &u1);
                        clip_affine_ge(sdL_num0 * 65536ll - tL_num0 * kL, sdL_step * 65536ll - tL_step * kL,
                                       65535ll * 65536ll, &u0, &u1);
                        clip_affine_le(sdR_num0, sdR_step, -4ll * 65536ll + 65535ll, &u0, &u1);
                        clip_affine_ge(-sdR_num0 * 65536ll - tR_num0 * kR, -sdR_step * 65536ll - tR_step * kR,
                                       0ll, &u0, &u1);
                        if (fade_w > 4)
                            clip_affine_le(near_num0, near_step, (int64_t)(so->max_dist4 - fade_w) * 65536ll + 65535ll, &u0, &u1);
                    }
                }
                if (u0 < u1) {
                    int ux_abs0 = ox0 + u0, ux_abs1 = ox0 + u1;
                    PXL_CNT(PXL_CNT_SOFT_OPT_D_HIT, 1);
                    fill_soft_umbra_span(so, yc4, ux_abs0, ux_abs1, check_body, sh_row);
                    if (so->opacity == 255 && (ux_abs0 <= nz0 || ux_abs1 >= nz1))
                        shrink_nz(sh_row, &nz0, &nz1);
                    if (c0 < u0)
                        raster_soft_penumbra_span(so, yc4, ox0, c0, u0, check_body, fade_w,
                                                  near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                                  sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
                    if (u1 < c1)
                        raster_soft_penumbra_span(so, yc4, ox0, u1, c1, check_body, fade_w,
                                                  near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                                  sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
                } else {
                    raster_soft_penumbra_span(so, yc4, ox0, c0, c1, check_body, fade_w,
                                              near_num0, near_step, tL_num0, tL_step, tR_num0, tR_step,
                                              sdL_num0, sdL_step, sdR_num0, sdR_step, sh_row);
                }
            }
        }
    }
}

/* ---------------------------------------------------------------- per-band lighting pass */

static inline uint16_t sat_add16(uint16_t a, uint32_t b) {
    uint32_t s = (uint32_t)a + b;
    return s > 65535u ? 65535u : (uint16_t)s;
}

static inline uint32_t quant_chan(uint32_t v, uint8_t q) {
    /* Quantize 8.8 channel (256 = 1.0) into q discrete steps: a table instead of the division per channel */
    if (q >= 2u && q <= PXL_QUANT_MAX)
        return quant_lut[q][v < 256u ? v : 256u];
    return quant_chan_calc(v, q);
}

/* Specialized bit-exact inner loop for flat-normal, non-specular point lights using Barrett radial falloff
   and Lz step-table cursor: zero sqrt and zero hardware divisions per pixel. */
static inline void shade_point_flat_nospec_row(const PxlLight *lt, int lx0, int lx1, int64_t dy2,
                                               uint64_t r4_inv, int r4_shift, const int64_t *bk,
                                               const uint32_t *arow, const uint8_t *sh_row,
                                               uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                               int has_sh, int falloff) {
    int64_t dx = (int64_t)lt->x4 - ((int64_t)lx0 * 16 + 8);
    int64_t r4_sq = lt->r4_sq;
    uint64_t r4_sq_u = (uint64_t)r4_sq;
    uint32_t cr = lt->cr, cg = lt->cg, cb = lt->cb;
    int32_t cur_lz = bsearch_lz(bk, dx * dx + dy2);
    int x = lx0;
#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2
    if (simd_avx2 && lx1 - x + 1 >= 8) {
        int done = pxl_shade_point_flat_nospec_avx2(lt, x, lx1, dy2, r4_inv, r4_shift, bk,
                                                    arow, sh_row, dr_row, dg_row, db_row,
                                                    has_sh, falloff, &cur_lz);
        if (done > 0) {
            x += done;
            dx -= (int64_t)done * 16;
        }
    }
#endif
    for (; x <= lx1; x++, dx -= 16) {
        int64_t d2;
        uint64_t num, q;
        uint32_t vis, u, att, w8;
        if (has_sh) {
            vis = sh_row[x];
            if (vis == 0 || arow[x] == 0)
                continue;
        } else {
            if (arow[x] == 0)
                continue;
            vis = 255u;
        }
        d2 = dx * dx + dy2;
        if (d2 >= r4_sq)
            continue;
        num = (uint64_t)d2 << 8;
        q = (num * r4_inv) >> r4_shift;
        q += ((q + 1u) * r4_sq_u <= num);
        u = 256u - (uint32_t)q;
        if (falloff == 2)
            att = (u * u) >> 8;
        else if (falloff == 1)
            att = u;
        else
            att = (((u * u) >> 8) * u) >> 8;
        if (att == 0)
            continue;
        while (cur_lz < 256 && d2 <= bk[cur_lz + 1])
            cur_lz++;
        while (cur_lz > 0 && d2 > bk[cur_lz])
            cur_lz--;
        if (cur_lz == 0)
            continue;
        if (has_sh)
            w8 = (((att * (uint32_t)cur_lz) >> 8) * vis + 127u) / 255u;
        else
            w8 = (att * (uint32_t)cur_lz) >> 8;
        if (w8 == 0)
            continue;
        dr_row[x] = sat_add16(dr_row[x], (cr * w8 + 128u) >> 8);
        dg_row[x] = sat_add16(dg_row[x], (cg * w8 + 128u) >> 8);
        db_row[x] = sat_add16(db_row[x], (cb * w8 + 128u) >> 8);
    }
}

/* ---------------------------------------------------------------- the general point / spot row, specialized */

/* pxl_shade_band's general point / spot loop for the common case (lz_bk available and Barrett u),
   with its loop-invariant choices made at compile time: one function per (has_sh, is_spot, has_norm, has_spec),
   shade_point_rows[] below. Share the direction reciprocal on normal-mapped rows, use att_lut for the three
   falloff formulas, keep the light's terms in locals (dr/dg/db uint16_t stores
   may alias PxlLight's uint16_t colours, so the plain loop reloads them), and without shadows (vis always 255)
   no "* vis / 255": (255 a + 127) / 255 == a and 255 b / 255 == b. */
typedef struct PointRow {
    const PxlLitGroup *lg;
    const PxlLight *lt;
    const int64_t *bk;                  /* the light's lz_bk (non-NULL) */
    const uint16_t *att;                /* att_lut[] of the light's falloff */
    const uint32_t *arow, *nrow;
    const uint8_t *sh_row;
    uint16_t *dr_row, *dg_row, *db_row;
    uint16_t *sr_row, *sg_row, *sb_row;
    int64_t dy, dy2, lz2;
    uint64_t r4_inv;
    int r4_shift, lx0, lx1;
    int min_spec_idx_lo, all_flat_min_lz;
} PointRow;

static PXL_ALWAYS_INLINE void shade_point_row(const PointRow *pr, const int has_sh, const int is_spot,
                                              const int has_norm, const int has_spec) {
    const PxlLitGroup *lg = pr->lg;
    const PxlLight *lt = pr->lt;
    const int64_t *bk = pr->bk;
    const uint16_t *att_tab = pr->att;
    const uint32_t *arow = pr->arow, *nrow = pr->nrow;
    const uint8_t *sh_row = pr->sh_row;
    uint16_t *dr_row = pr->dr_row, *dg_row = pr->dg_row, *db_row = pr->db_row;
    uint16_t *sr_row = pr->sr_row, *sg_row = pr->sg_row, *sb_row = pr->sb_row;
    const int64_t dy = pr->dy, dy2 = pr->dy2, lz2 = pr->lz2, r4_sq = lt->r4_sq;
    const uint64_t r4_sq_u = (uint64_t)r4_sq, r4_inv = pr->r4_inv;
    const int r4_shift = pr->r4_shift, lx1 = pr->lx1;
    const uint32_t cr = lt->cr, cg = lt->cg, cb = lt->cb;
    const int32_t sdx8 = lt->sdx8, cos_in8 = lt->cos_in8, cos_out8 = lt->cos_out8;
    const int32_t dy_sd = (int32_t)dy * lt->sdy8;
    int64_t dx = (int64_t)lt->x4 - ((int64_t)pr->lx0 * 16 + 8);
    int32_t cur_lz = has_norm ? 0 : bsearch_lz(bk, dx * dx + dy2);
    int x = pr->lx0;
    PXL_CNT(PXL_CNT_ROW_SPAN, lx1 - x + 1);
#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2
    if (simd_avx2 && !is_spot && lx1 - x + 1 >= 8) {
        static const PxlSpecTables st = { spec_lut, spec_min_idx, spec_thr, spec_flat_fast, spec_min_lz, spec_rcp };
        int done = 0;
        if (has_norm)
            done = pxl_shade_point_norm_avx2(lg, lt, x, lx1, dy, dy2, lz2, r4_inv, r4_shift,
                                             arow, nrow, sh_row, dr_row, dg_row, db_row,
                                             sr_row, sg_row, sb_row, soft_rcp, d3_rcp_hi,
                                             &st, pr->min_spec_idx_lo, has_sh, has_spec);
        else if (has_spec)
            done = pxl_shade_point_flat_spec_avx2(lg, lt, x, lx1, dy, dy2, lz2, r4_inv, r4_shift, bk,
                                                  arow, nrow, sh_row, dr_row, dg_row, db_row,
                                                  sr_row, sg_row, sb_row, soft_rcp, d3_rcp_hi,
                                                  &st, pr->all_flat_min_lz, has_sh, &cur_lz);
        if (done > 0) {
            x += done;
            dx -= (int64_t)done * 16;
        }
    }
#endif
    for (; x <= lx1; x++, dx -= 16) {
        int64_t d2;
        uint64_t num, q, rcp = 0;
        uint32_t vis, u, att, d3 = 0, nw, ndotl, w8;
        int32_t Lx = 0, Ly = 0, Lz;
        uint8_t mid, spec_str;
        int nx, ny, nz;
        if (has_sh) {
            vis = sh_row[x];
            if (vis == 0 || arow[x] == 0)
                continue;
        } else {
            if (arow[x] == 0)
                continue;
            vis = 255u;
        }
        PXL_CNT(PXL_CNT_ROW_LIVE, 1);
        d2 = dx * dx + dy2;
        if (d2 >= r4_sq)
            continue;
        PXL_CNT(PXL_CNT_ROW_IN, 1);
        num = (uint64_t)d2 << 8;
        q = (num * r4_inv) >> r4_shift;
        q += ((q + 1u) * r4_sq_u <= num);
        u = 256u - (uint32_t)q;                 /* (1..256: d2 < r4^2) */
        att = att_tab[u];
        if (att == 0)
            continue;
        if (is_spot && d2 > 0) {
            uint32_t d2d = isqrt64_in((uint64_t)d2);
            int32_t cos_a = (-(int32_t)dx * sdx8 - dy_sd) / (int32_t)d2d;
            if (cos_a <= cos_out8)
                continue;
            if (cos_a < cos_in8) {
                uint32_t t = (uint32_t)(((cos_a - cos_out8) * 256) / (cos_in8 - cos_out8));
                uint32_t sm = (t * t * (768u - 2u * t)) >> 16;
                att = (att * sm) >> 8;
                if (att == 0)
                    continue;
            }
        }
        PXL_CNT(PXL_CNT_ROW_ATT, 1);
        /* With normals, share the distance and reciprocal across all three components.
           The row dispatch requires bk != NULL, hence 1 <= z4 <= d3. Flat rows usually
           need only Lz, so keep the threshold cursor and defer the square root there. */
        if (has_norm) {
            d3 = isqrt64_in((uint64_t)(d2 + lz2));
            rcp = direction_rcp(d3);
            Lz = rcp ? (int32_t)((lt->z4 * rcp) >> 28) : (lt->z4 * 256) / (int32_t)d3;
            PXL_CNT(PXL_CNT_ROW_D3, 1);
        } else {
            while (cur_lz < 256 && d2 <= bk[cur_lz + 1])
                cur_lz++;
            while (cur_lz > 0 && d2 > bk[cur_lz])
                cur_lz--;
            Lz = cur_lz;
        }
        nw = nrow[x];
        mid = (uint8_t)(nw >> 24);
        spec_str = has_spec ? lg->mats[mid].spec_str : 0;
        nx = (int)(int8_t)(nw & 0xFFu);
        ny = (int)(int8_t)((nw >> 8) & 0xFFu);
        nz = (int)((nw >> 16) & 0xFFu);
        if (has_norm && (nx != 0 || ny != 0)) {
            int dot;
            Lx = direction_component((int32_t)dx, d3, rcp);
            Ly = direction_component((int32_t)dy, d3, rcp);
            dot = nx * Lx + ny * Ly + nz * Lz;
            if (dot <= 0)
                continue;
            ndotl = (uint32_t)(dot + 63) / 127u;
            if (ndotl > 256u) ndotl = 256u;
        } else {
            ndotl = (uint32_t)Lz;
            if (has_norm) {
                ndotl = ((uint32_t)(nz * Lz) + 63u) / 127u;
                if (ndotl > 256u) ndotl = 256u;
            }
            if (ndotl == 0)
                continue;
            if (has_spec && spec_str > 0) {
                uint8_t tier = lg->mats[mid].spec_tier;
                if (spec_flat_fast[tier] && nx == 0 && ny == 0 && nz == 127
                    && (uint32_t)(Lz - 1) < 256u && Lz < spec_min_lz[tier]) {
                    spec_str = 0;
                } else {
                    if (!has_norm) {
                        d3 = isqrt64_in((uint64_t)(d2 + lz2));
                        rcp = direction_rcp(d3);
                        PXL_CNT(PXL_CNT_ROW_D3, 1);
                    }
                    Lx = direction_component((int32_t)dx, d3, rcp);
                    Ly = direction_component((int32_t)dy, d3, rcp);
                }
            }
        }
        if (has_sh)
            w8 = (((att * ndotl) >> 8) * vis + 127u) / 255u;
        else
            w8 = (att * ndotl) >> 8;
        if (w8 == 0)
            continue;
        PXL_CNT(PXL_CNT_ROW_LIT, 1);
        dr_row[x] = sat_add16(dr_row[x], (cr * w8 + 128u) >> 8);
        dg_row[x] = sat_add16(dg_row[x], (cg * w8 + 128u) >> 8);
        db_row[x] = sat_add16(db_row[x], (cb * w8 + 128u) >> 8);
        if (has_spec && spec_str > 0) {
            int32_t hz = Lz + 256;
            int nh = nx * Lx + ny * Ly + nz * hz;
            uint8_t tier = lg->mats[mid].spec_tier;
            if (spec_flat_fast[tier] && nx == 0 && ny == 0 && nz == 127 && (uint32_t)Lz <= 256u
                && (uint32_t)(Lx * Lx + Ly * Ly + hz * hz) >= spec_thr[tier][Lz]) {
                /* no highlight */
            } else if (nh > 0 && (int64_t)nh * 255 >= (int64_t)spec_min_idx[tier] * 127 * hz) {
                uint32_t hlen = isqrt32_in((uint32_t)(Lx * Lx + Ly * Ly + hz * hz));
                int idx;
                uint32_t spv;
                PXL_CNT(PXL_CNT_ROW_HLEN, 1);
                if (hlen == 0) {
                    idx = 0;
                } else if (nh >= 127 * (int)hlen) {
                    idx = 255;
                } else if (hlen <= PXL_SPEC_HLEN_MAX) {
                    idx = (int)((((uint64_t)(uint32_t)nh * 255u) * spec_rcp[hlen]) >> 41);
                } else {
                    idx = (nh * 255) / (127 * (int)hlen);
                    if (idx > 255) idx = 255;
                }
                spv = spec_lut[tier][idx];
                if (spv > 0) {
                    uint32_t sw = (((spv * spec_str) >> 7) * att) >> 8;
                    if (has_sh)
                        sw = sw * vis / 255u;
                    sr_row[x] = sat_add16(sr_row[x], (cr * sw + 128u) >> 8);
                    sg_row[x] = sat_add16(sg_row[x], (cg * sw + 128u) >> 8);
                    sb_row[x] = sat_add16(sb_row[x], (cb * sw + 128u) >> 8);
                }
            }
        }
    }
}

#define PXL_POINT_ROW_FN(sh, sp, nm, sc)                                                                       \
    static void shade_point_row_##sh##sp##nm##sc(const PointRow *pr) { shade_point_row(pr, sh, sp, nm, sc); }
PXL_POINT_ROW_FN(0, 0, 0, 0)
PXL_POINT_ROW_FN(0, 0, 0, 1)
PXL_POINT_ROW_FN(0, 0, 1, 0)
PXL_POINT_ROW_FN(0, 0, 1, 1)
PXL_POINT_ROW_FN(0, 1, 0, 0)
PXL_POINT_ROW_FN(0, 1, 0, 1)
PXL_POINT_ROW_FN(0, 1, 1, 0)
PXL_POINT_ROW_FN(0, 1, 1, 1)
PXL_POINT_ROW_FN(1, 0, 0, 0)
PXL_POINT_ROW_FN(1, 0, 0, 1)
PXL_POINT_ROW_FN(1, 0, 1, 0)
PXL_POINT_ROW_FN(1, 0, 1, 1)
PXL_POINT_ROW_FN(1, 1, 0, 0)
PXL_POINT_ROW_FN(1, 1, 0, 1)
PXL_POINT_ROW_FN(1, 1, 1, 0)
PXL_POINT_ROW_FN(1, 1, 1, 1)

/* index 8 has_sh + 4 is_spot + 2 has_norm + has_spec */
static void (*const shade_point_rows[16])(const PointRow *) = {
    shade_point_row_0000, shade_point_row_0001, shade_point_row_0010, shade_point_row_0011,
    shade_point_row_0100, shade_point_row_0101, shade_point_row_0110, shade_point_row_0111,
    shade_point_row_1000, shade_point_row_1001, shade_point_row_1010, shade_point_row_1011,
    shade_point_row_1100, shade_point_row_1101, shade_point_row_1110, shade_point_row_1111,
};

/* A spot's cone, clipped row by row before its shadows and shading (not in the shadow view, the one place where
   another light reads a light's shadow row). For cos_out8 = c >= 1 the plain loop's test passes, d2 > 0, only if
   n = u.sd >= (c + 1) s with u = pixel - light (28.4), s = isqrt(d2) > |u| - 1: so cos(u, sd) > k0 =
   (c + 1)(1 - 1/RHO0)/|sd| wherever |u| >= RHO0. Every pixel it lights lies in the convex cone of half-angle
   acos(k0) (two half-planes through the light) or in the disk |u| < RHO0 (the d2 == 0 pixel too); on a row
   that is an interval, widened by PXL_CONE_MARGIN pixels (far more than the doubles' error). The plain test still
   decides each pixel inside it. */
#define PXL_CONE_RHO0 64.0
#define PXL_CONE_MARGIN 2

static int cone_setup(const PxlLight *lt, double m[5]) {
    double sl, k0, s0, sx, sy;
    if (lt->kind != PXL_LIGHT_SPOT || lt->cos_out8 < 1)
        return 0;                               /* (180 degrees or more: no convex cone) */
    sl = sqrt((double)lt->sdx8 * (double)lt->sdx8 + (double)lt->sdy8 * (double)lt->sdy8);
    if (!(sl >= 1.0))
        return 0;
    k0 = (double)(lt->cos_out8 + 1) * (1.0 - 1.0 / PXL_CONE_RHO0) / sl * (1.0 - 1e-9);
    m[4] = 0.0;                                 /* (k0 >= 1: no pixel beyond the disk) */
    if (k0 < 1.0) {
        s0 = sqrt(1.0 - k0 * k0);
        sx = (double)lt->sdx8 / sl;
        sy = (double)lt->sdy8 / sl;
        m[0] = s0 * sx + k0 * sy;               /* the inward normals of the cone's two edges */
        m[1] = s0 * sy - k0 * sx;
        m[2] = s0 * sx - k0 * sy;
        m[3] = s0 * sy + k0 * sx;
        m[4] = 1.0;
    }
    return 1;
}

/* [*lx0, *lx1] cut to the cone's pixels on the row whose centers are V = yc4 - y4 below the light; 0: none */
static int cone_row(const PxlLight *lt, const double m[5], int64_t V, int *lx0, int *lx1) {
    const double big = 1e300, r2 = PXL_CONE_RHO0 * PXL_CONE_RHO0;
    double lo = big, hi = -big, x4 = (double)lt->x4, v = (double)V, a, b;
    if (m[4] != 0.0) {
        double clo = -big, chi = big;
        int k;
        for (k = 0; k < 4; k += 2) {
            double mx = m[k], c = -m[k + 1] * v;            /* mx (X - x4) >= c */
            if (mx > 1e-9) {
                double t = x4 + c / mx;
                if (t > clo) clo = t;
            } else if (mx < -1e-9) {
                double t = x4 + c / mx;
                if (t < chi) chi = t;
            }                                   /* (an edge along the row: no bound from it, the wider clip) */
        }
        if (clo <= chi) {
            lo = clo;
            hi = chi;
        }
    }
    if (v * v < r2) {
        double h = sqrt(r2 - v * v);
        if (x4 - h < lo) lo = x4 - h;
        if (x4 + h > hi) hi = x4 + h;
    }
    if (lo > hi)
        return 0;
    a = floor((lo - 8.0) / 16.0) - PXL_CONE_MARGIN;        /* (pixel x's center is 16 x + 8) */
    b = ceil((hi - 8.0) / 16.0) + PXL_CONE_MARGIN;
    if (a > (double)*lx1 || b < (double)*lx0)
        return 0;
    if (a > (double)*lx0)
        *lx0 = (int)a;
    if (b < (double)*lx1)
        *lx1 = (int)b;
    return 1;
}

/* A point / spot light's falloff ring, clipped the same way (and in the same views): att == 0 where u < umin
   (att_umin, 16 for quad, 43 for cubic), and u >= umin iff floor(256 d2 / r4^2) <= 256 - umin iff
   256 d2 < (257 - umin) r4^2 iff d2 < ring_lim(lt) below (<= r4^2). The light's row span then comes from ring_lim
   instead of r4^2: every pixel it lights, the plain loop still deciding each one. */
static int64_t ring_lim(const PxlLight *lt) {
    int64_t k = 257 - att_umin[att_kind(lt->falloff)];
    if (lt->r4_sq <= 0 || k >= 256 || lt->r4_sq > (INT64_MAX / 256))
        return lt->r4_sq;
    return (k * lt->r4_sq - 1) / 256 + 1;
}

/* SOFIA_PIXEL_LIGHT_CHECK: pixels of [ox0, ox1] outside [lx0, lx1] (all of them when lx0 > lx1) that the plain
   loop would light: d2 < r4^2, att != 0 and, for a spot, d2 == 0 or cos_a > cos_out8 */
static uint64_t clip_check(const PxlLight *lt, int64_t dy, int ox0, int ox1, int lx0, int lx1) {
    const uint16_t *att = att_lut[att_kind(lt->falloff)];
    uint64_t bad = 0;
    int x;
    for (x = ox0; x <= ox1; x++) {
        int64_t dx, d2;
        uint32_t u;
        if (x >= lx0 && x <= lx1)
            continue;
        dx = (int64_t)lt->x4 - ((int64_t)x * 16 + 8);
        d2 = dx * dx + dy * dy;
        if (d2 >= lt->r4_sq)
            continue;
        u = 256u - (uint32_t)(((uint64_t)d2 << 8) / (uint64_t)lt->r4_sq);
        if (att[u] == 0)
            continue;
        if (lt->kind == PXL_LIGHT_SPOT && d2 > 0
            && (-(int32_t)dx * lt->sdx8 - (int32_t)dy * lt->sdy8) / (int32_t)isqrt64_in((uint64_t)d2) <= lt->cos_out8)
            continue;
        bad++;
    }
    return bad;
}

#define PXL_MARK(sec)                                                                                          \
    do {                                                                                                       \
        if (prof) {                                                                                            \
            uint64_t t_ = tick_now();                                                                          \
            pacc[sec] += t_ - pt;                                                                              \
            pt = t_;                                                                                           \
        }                                                                                                      \
    } while (0)
#define PXL_FLUSH()                                                                                            \
    do {                                                                                                       \
        if (prof) {                                                                                            \
            int k_;                                                                                            \
            for (k_ = 0; k_ <= PXL_PROF_SHADE_OTHER; k_++)                                                     \
                buf->prof[k_] += pacc[k_];                                                                     \
        }                                                                                                      \
        PXL_CNT_FLUSH(buf);                                                                                    \
    } while (0)

void pxl_shade_band(const PxlLitGroup *lg, PxlBandBuf *buf, int y0_buf, int ylo, int yhi, int x0, int x1) {
    /* SOFIA_PIXEL_PROFILE: each stretch's ticks to the section it ends (PXL_MARK), into buf at the end */
    const int prof = prof_on, check = check_on;
    uint64_t pacc[PXL_PROF_SHADE_OTHER + 1] = {0}, pt = prof ? tick_now() : 0;
    int Y, w = buf->width;
    int ar = (int)((lg->ambient >> 16) & 0xFFu);
    int ag = (int)((lg->ambient >> 8) & 0xFFu);
    int ab = (int)(lg->ambient & 0xFFu);
    uint16_t amb_r8 = (uint16_t)((ar * 256 + 127) / 255);
    uint16_t amb_g8 = (uint16_t)((ag * 256 + 127) / 255);
    uint16_t amb_b8 = (uint16_t)((ab * 256 + 127) / 255);
    int has_norm = lg->has_normal_tex;
    int has_spec = lg->has_spec;
    int has_em = lg->has_emissive_blend;
    int dbg = lg->debug_mode;
    uint8_t quant_q = lg->quantize;
    const uint16_t *qlut = (quant_q >= 2u && quant_q <= PXL_QUANT_MAX) ? quant_lut[quant_q] : NULL;

    if (ylo > yhi || x0 > x1)
        return;
    if (dbg == PXL_DBG_ALBEDO)
        return;

    if (dbg == PXL_DBG_NORMAL) {
        for (Y = ylo; Y <= yhi; Y++) {
            int r = Y - y0_buf, x;
            uint32_t *arow = buf->albedo + (size_t)r * (size_t)w;
            const uint32_t *nrow = buf->normal + (size_t)r * (size_t)w;
            for (x = x0; x <= x1; x++) {
                uint32_t a = arow[x] >> 24;
                if (a == 0)
                    continue;
                {
                    uint32_t nw = nrow[x];
                    int nx = (int)(int8_t)(nw & 0xFFu);
                    int ny = (int)(int8_t)((nw >> 8) & 0xFFu);
                    int nz = (int)((nw >> 16) & 0xFFu);
                    uint32_t rr = (uint32_t)clamp_i(128 + nx, 0, 255);
                    uint32_t gg = (uint32_t)clamp_i(128 - ny, 0, 255);  /* OpenGL +Y up visualization */
                    uint32_t bb = (uint32_t)clamp_i(128 + nz, 0, 255);
                    rr = (rr * a + 127u) / 255u;
                    gg = (gg * a + 127u) / 255u;
                    bb = (bb * a + 127u) / 255u;
                    arow[x] = (a << 24) | (rr << 16) | (gg << 8) | bb;
                }
            }
        }
        PXL_MARK(PXL_PROF_COMBINE);
        PXL_FLUSH();
        return;
    }

    /* Fast path: zero lights (pure ambient + emissive; bit-exact identity when ambient == 0xFFFFFF). The light level
       is the ambient alone, quantized here the way the full pass quantizes it */
    if (lg->nlights == 0 && dbg == PXL_DBG_NONE) {
        if (lg->quantize >= 2) {
            amb_r8 = (uint16_t)quant_chan(amb_r8, lg->quantize);
            amb_g8 = (uint16_t)quant_chan(amb_g8, lg->quantize);
            amb_b8 = (uint16_t)quant_chan(amb_b8, lg->quantize);
        }
        for (Y = ylo; Y <= yhi; Y++) {
            int r = Y - y0_buf, x;
            uint32_t *arow = buf->albedo + (size_t)r * (size_t)w;
            const uint32_t *nrow = buf->normal + (size_t)r * (size_t)w;
            const uint32_t *erow = has_em ? buf->emissive + (size_t)r * (size_t)w : NULL;
            for (x = x0; x <= x1; x++) {
                uint32_t alb = arow[x], a = alb >> 24;
                uint32_t em_px = erow != NULL ? erow[x] : 0;
                if (a == 0 && em_px == 0)
                    continue;
                {
                    uint32_t pr = (alb >> 16) & 0xFFu, pg = (alb >> 8) & 0xFFu, pb = alb & 0xFFu;
                    uint8_t mid = (uint8_t)(nrow[x] >> 24);
                    uint8_t em = lg->mats[mid].emissive;
                    uint32_t lr = (pr * amb_r8 + 128u) >> 8;
                    uint32_t lgc = (pg * amb_g8 + 128u) >> 8;
                    uint32_t lb = (pb * amb_b8 + 128u) >> 8;
                    if (em > 0) {
                        uint32_t ie = 255u - em;
                        lr = (lr * ie + pr * em + 127u) / 255u;
                        lgc = (lgc * ie + pg * em + 127u) / 255u;
                        lb = (lb * ie + pb * em + 127u) / 255u;
                    }
                    if (em_px != 0) {
                        uint32_t ea = em_px >> 24;
                        lr += (em_px >> 16) & 0xFFu;
                        lgc += (em_px >> 8) & 0xFFu;
                        lb += em_px & 0xFFu;
                        a += ea;
                        if (a > 255u) a = 255u;
                    }
                    if (lr > 255u) lr = 255u;
                    if (lgc > 255u) lgc = 255u;
                    if (lb > 255u) lb = 255u;
                    arow[x] = (a << 24) | (lr << 16) | (lgc << 8) | lb;
                }
            }
        }
        PXL_MARK(PXL_PROF_COMBINE);
        PXL_FLUSH();
        return;
    }

    /* The span clips, not in the shadow view nor with SOFIA_PIXEL_LIGHT_PLAIN: the falloff rings (ring_lim) and
       the spots' cones (cone_setup); and the specialized point / spot rows (shade_point_rows) */
    const int clip = !plain_on && dbg != PXL_DBG_SHADOW, fast_rows = !plain_on;
    int min_spec_idx_lo = 256, all_flat_min_lz = 257, has_mat_emissive = 0;
    {
        int mi;
        for (mi = 0; mi < lg->nmats; mi++) {
            if (lg->mats[mi].emissive > 0)
                has_mat_emissive = 1;
            if (has_spec && lg->mats[mi].spec_str > 0) {
                uint8_t tier = lg->mats[mi].spec_tier;
                if (spec_min_idx[tier] < min_spec_idx_lo)
                    min_spec_idx_lo = spec_min_idx[tier];
                if (!spec_flat_fast[tier])
                    all_flat_min_lz = 0;
                else if (all_flat_min_lz > 0 && spec_min_lz[tier] < all_flat_min_lz)
                    all_flat_min_lz = spec_min_lz[tier];
            }
        }
        if (!has_spec || all_flat_min_lz == 257)
            all_flat_min_lz = 0;
    }
    (void)min_spec_idx_lo;
    (void)all_flat_min_lz;
    (void)has_mat_emissive;
    double cone_m[PXL_MAX_LIGHTS][5] = {{0}};
    int64_t ring_m[PXL_MAX_LIGHTS];
    int cone_on[PXL_MAX_LIGHTS];
    {
        int li;
        for (li = 0; li < lg->nlights; li++) {
            const PxlLight *lt = &lg->lights[li];
            cone_on[li] = clip && cone_setup(lt, cone_m[li]);
            ring_m[li] = (clip && lt->kind != PXL_LIGHT_DIR) ? ring_lim(lt) : lt->r4_sq;
        }
    }

    /* Pre-filter soft occluders and hard/soft shadow wedges once per band [ylo, yhi] using conservative
       28.4 band bounding boxes + half-plane culling, and initialize exact incremental per-row DDAs. */
    uint16_t band_soft[PXL_MAX_LIGHTS][PXL_MAX_SOFT_OCCS];
    int band_soft_n[PXL_MAX_LIGHTS];
    int band_wdda_off[PXL_MAX_LIGHTS], band_wdda_n[PXL_MAX_LIGHTS];
    int band_swdda_off[PXL_MAX_LIGHTS];
    int band_bx0[PXL_MAX_LIGHTS], band_bx1[PXL_MAX_LIGHTS];
    int band_by0[PXL_MAX_LIGHTS], band_by1[PXL_MAX_LIGHTS];
    int use_band = (yhi > ylo);
    int use_band_wdda = 0, use_band_swdda = 0;
    if (use_band) {
        int li, tot_wdda = 0, tot_swdda = 0;
        for (li = 0; li < lg->nlights; li++) {
            const PxlLight *lt = &lg->lights[li];
            int n = 0, wn = 0, k;
            band_wdda_off[li] = 0;
            band_wdda_n[li] = 0;
            band_swdda_off[li] = -1;
            band_bx0[li] = 1;
            band_bx1[li] = 0;
            band_by0[li] = 1;
            band_by1[li] = 0;
            if (lt->cast_shadow && lt->bx0 <= lt->bx1 && lt->by0 <= yhi && lt->by1 >= ylo
                && (lt->soft_count > 0 || lt->wedge_count > 0)) {
                int y_lo_b = lt->by0 > ylo ? lt->by0 : ylo;
                int y_hi_b = lt->by1 < yhi ? lt->by1 : yhi;
                int bx_lo = x1 + 1, bx_hi = x0 - 1, by_lo = y_hi_b + 1, by_hi = y_lo_b - 1;
                int yb;
                for (yb = y_lo_b; yb <= y_hi_b; yb++) {
                    int rb = yb - y0_buf;
                    int rx0 = buf->dirty_x0[rb] > x0 ? buf->dirty_x0[rb] : x0;
                    int rx1 = buf->dirty_x1[rb] < x1 ? buf->dirty_x1[rb] : x1;
                    int lx0, lx1;
                    if (rx0 > rx1)
                        continue;
                    if (lt->kind == PXL_LIGHT_DIR) {
                        lx0 = rx0;
                        lx1 = rx1;
                    } else {
                        int64_t dy = (int64_t)lt->y4 - (yb * 16 + 8);
                        int64_t lim = clip ? ring_m[li] : lt->r4_sq;
                        int64_t rem = lim - dy * dy;
                        int32_t hspan4;
                        if (rem <= 0)
                            continue;
                        hspan4 = (int32_t)isqrt64_in((uint64_t)rem);
                        lx0 = floor_div16(lt->x4 - hspan4 + 7);
                        lx1 = floor_div16(lt->x4 + hspan4 - 8);
                        if (lx0 < rx0) lx0 = rx0;
                        if (lx1 > rx1) lx1 = rx1;
                        if (lx0 > lx1)
                            continue;
                        if (cone_on[li] && !cone_row(lt, cone_m[li], -dy, &lx0, &lx1))
                            continue;
                    }
                    if (lx0 < bx_lo) bx_lo = lx0;
                    if (lx1 > bx_hi) bx_hi = lx1;
                    if (yb < by_lo) by_lo = yb;
                    if (yb > by_hi) by_hi = yb;
                }
                band_bx0[li] = bx_lo;
                band_bx1[li] = bx_hi;
                band_by0[li] = by_lo;
                band_by1[li] = by_hi;
                if (bx_lo <= bx_hi && by_lo <= by_hi) {
                    int32_t px_min4 = bx_lo * 16 + 8, px_max4 = bx_hi * 16 + 8;
                    if (lt->soft_count > 0) {
                        const PxlSoftOcc *base = &lg->softs[lt->soft_first];
                        int pass;
                        /* Partition opaque (opacity == 255) soft occluders before translucent ones: min() is commutative
                           and associative (bit-exact), and opaque umbras write 0 early so translucent occluders skip them. */
                        for (pass = 0; pass < 2; pass++) {
                            for (k = 0; k < lt->soft_count; k++) {
                                const PxlSoftOcc *so = &base[k];
                                int sy0, sy1;
                                if ((pass == 0) ? (so->opacity != 255) : (so->opacity == 255))
                                    continue;
                                sy0 = so->is_dir ? so->outer.y0 : so->wouter.y0;
                                sy1 = so->is_dir ? so->outer.y1 : so->wouter.y1;
                                if (sy0 > by_hi || sy1 < by_lo)
                                    continue;
                                PXL_CNT(PXL_CNT_SOFT_BAND_CAND, 1);
                                if (so->is_dir) {
                                    if (!quad_hits_x(&so->outer, px_min4, px_max4)) {
                                        PXL_CNT(PXL_CNT_SOFT_BAND_REJ, 1);
                                        continue;
                                    }
                                } else {
                                    int wy0 = sy0 > by_lo ? sy0 : by_lo;
                                    int wy1 = sy1 < by_hi ? sy1 : by_hi;
                                    if (!wedge_hits_box(&so->wouter, px_min4, px_max4,
                                                        wy0 * 16 + 8, wy1 * 16 + 8)) {
                                        PXL_CNT(PXL_CNT_SOFT_BAND_REJ, 1);
                                        if (check) {
                                            int yc, tx0, tx1;
                                            for (yc = wy0; yc <= wy1; yc++)
                                                if (wedge_row_span(&so->wouter, yc * 16 + 8, bx_lo, bx_hi + 1, &tx0, &tx1))
                                                    buf->check_fail++;
                                        }
                                        continue;
                                    }
                                }
                                band_soft[li][n++] = (uint16_t)k;
                            }
                        }
                        if (n > 0 && lt->kind != PXL_LIGHT_DIR)
                            tot_swdda += n * 2;
                    }
                    if (lt->wedge_count > 0) {
                        const PxlWedge *wbase = &lg->wedges[lt->wedge_first];
                        for (k = 0; k < lt->wedge_count; k++) {
                            const PxlWedge *w = &wbase[k];
                            if (w->y0 <= by_hi && w->y1 >= by_lo) {
                                int wy0 = w->y0 > by_lo ? w->y0 : by_lo;
                                int wy1 = w->y1 < by_hi ? w->y1 : by_hi;
                                if (wedge_hits_box(w, px_min4, px_max4, wy0 * 16 + 8, wy1 * 16 + 8))
                                    wn++;
                            }
                        }
                        tot_wdda += wn;
                    }
                }
            }
            band_soft_n[li] = n;
        }
        if (tot_wdda > 0) {
            if (tot_wdda > buf->cap_band_wdda) {
                PxlWedgeDDA *nw = (PxlWedgeDDA *)realloc(buf->band_wdda, (size_t)tot_wdda * sizeof(PxlWedgeDDA));
                if (nw != NULL) {
                    buf->band_wdda = nw;
                    buf->cap_band_wdda = tot_wdda;
                }
            }
            if (buf->band_wdda != NULL && buf->cap_band_wdda >= tot_wdda) {
                int pos = 0;
                use_band_wdda = 1;
                for (li = 0; li < lg->nlights; li++) {
                    const PxlLight *lt = &lg->lights[li];
                    int k, start = pos;
                    band_wdda_off[li] = start;
                    if (lt->cast_shadow && lt->wedge_count > 0 && band_bx0[li] <= band_bx1[li] && band_by0[li] <= band_by1[li]) {
                        const PxlWedge *wbase = &lg->wedges[lt->wedge_first];
                        int by_lo = band_by0[li], by_hi = band_by1[li];
                        int32_t px_min4 = band_bx0[li] * 16 + 8, px_max4 = band_bx1[li] * 16 + 8;
                        for (k = 0; k < lt->wedge_count; k++) {
                            const PxlWedge *w = &wbase[k];
                            if (w->y0 <= by_hi && w->y1 >= by_lo) {
                                int wy0 = w->y0 > by_lo ? w->y0 : by_lo;
                                int wy1 = w->y1 < by_hi ? w->y1 : by_hi;
                                if (wedge_hits_box(w, px_min4, px_max4, wy0 * 16 + 8, wy1 * 16 + 8))
                                    wedge_dda_init(&buf->band_wdda[pos++], w, wy0);
                            }
                        }
                    }
                    band_wdda_n[li] = pos - start;
                }
            }
        } else {
            /* Zero wedges overlap this band across all lights: hard wedge rasterization can be skipped directly. */
            use_band_wdda = 1;
        }
        if (tot_swdda > 0) {
            if (tot_swdda > buf->cap_band_swdda) {
                PxlWedgeDDA *nsw = (PxlWedgeDDA *)realloc(buf->band_swdda, (size_t)tot_swdda * sizeof(PxlWedgeDDA));
                if (nsw != NULL) {
                    buf->band_swdda = nsw;
                    buf->cap_band_swdda = tot_swdda;
                }
            }
            if (buf->band_swdda != NULL && buf->cap_band_swdda >= tot_swdda) {
                int pos = 0;
                use_band_swdda = 1;
                for (li = 0; li < lg->nlights; li++) {
                    const PxlLight *lt = &lg->lights[li];
                    int n = band_soft_n[li], k;
                    if (n > 0 && lt->kind != PXL_LIGHT_DIR) {
                        const PxlSoftOcc *base = &lg->softs[lt->soft_first];
                        int by_lo = band_by0[li], by_hi = band_by1[li];
                        band_swdda_off[li] = pos;
                        for (k = 0; k < n; k++) {
                            const PxlSoftOcc *so = &base[band_soft[li][k]];
                            int yso = so->wouter.y0 > by_lo ? so->wouter.y0 : by_lo;
                            wedge_dda_init(&buf->band_swdda[pos], &so->wouter, yso);
                            if (so->has_umbra && so->opacity == 255
                                && so->wumbra.y0 <= by_hi && so->wumbra.y1 >= by_lo) {
                                int ysu = so->wumbra.y0 > by_lo ? so->wumbra.y0 : by_lo;
                                wedge_dda_init(&buf->band_swdda[pos + 1], &so->wumbra, ysu);
                            }
                            pos += 2;
                        }
                    }
                }
            }
        }
    }
    PXL_MARK(PXL_PROF_SHADE_OTHER);

    /* Full multi-light band pass: row by row */
    for (Y = ylo; Y <= yhi; Y++) {
        int r = Y - y0_buf, x, li, yc4 = Y * 16 + 8;
        int rx0 = buf->dirty_x0[r] > x0 ? buf->dirty_x0[r] : x0;
        int rx1 = buf->dirty_x1[r] < x1 ? buf->dirty_x1[r] : x1;
        size_t acc_off = (size_t)r * (size_t)buf->acc_stride;
        uint32_t *arow = buf->albedo + (size_t)r * (size_t)w;
        const uint32_t *nrow = buf->normal + (size_t)r * (size_t)w;
        const uint32_t *erow = has_em ? buf->emissive + (size_t)r * (size_t)w : NULL;
        uint16_t *dr_row = buf->diff_r + acc_off;
        uint16_t *dg_row = buf->diff_g + acc_off;
        uint16_t *db_row = buf->diff_b + acc_off;
        uint16_t *sr_row = has_spec ? buf->spec_r + acc_off : NULL;
        uint16_t *sg_row = has_spec ? buf->spec_g + acc_off : NULL;
        uint16_t *sb_row = has_spec ? buf->spec_b + acc_off : NULL;
        uint8_t *sh_row = buf->shadow + (size_t)r * (size_t)w;
        if (rx0 > rx1)
            continue;
        if (dbg == PXL_DBG_SHADOW) {
            /* Track minimum visibility across all shadow-casting lights in dr_row[x] */
            for (x = rx0; x <= rx1; x++)
                dr_row[x] = 255;
        } else {
            for (x = rx0; x <= rx1; x++) {
                dr_row[x] = amb_r8;
                dg_row[x] = amb_g8;
                db_row[x] = amb_b8;
            }
            if (has_spec) {
                size_t nb = (size_t)(rx1 - rx0 + 1) * sizeof(uint16_t);
                memset(sr_row + rx0, 0, nb);
                memset(sg_row + rx0, 0, nb);
                memset(sb_row + rx0, 0, nb);
            }
        }

        for (li = 0; li < lg->nlights; li++) {
            const PxlLight *lt = &lg->lights[li];
            int lx0, lx1, has_sh, soft_n, hard_n, use_wdda;
            if (lt->bx0 > lt->bx1 || Y < lt->by0 || Y > lt->by1)
                continue;
            if (lt->kind == PXL_LIGHT_DIR) {
                lx0 = rx0;
                lx1 = rx1;
            } else {
                int64_t dy = (int64_t)lt->y4 - yc4;
                int64_t rem = lt->r4_sq - dy * dy;
                int32_t hspan4;
                if (rem <= 0)
                    continue;
                hspan4 = (int32_t)isqrt64_in((uint64_t)rem);
                /* centers 16x + 8 within x4 +- hspan4, the same on both sides */
                lx0 = floor_div16(lt->x4 - hspan4 + 7);
                lx1 = floor_div16(lt->x4 + hspan4 - 8);
                if (lx0 < rx0) lx0 = rx0;
                if (lx1 > rx1) lx1 = rx1;
                if (lx0 > lx1)
                    continue;
                if (clip) {                     /* (the shadow row of the pixels left out is read by nobody) */
                    int ox0 = lx0, ox1 = lx1, keep = 1;
                    int64_t crem = ring_m[li] - dy * dy;
                    if (crem <= 0) {
                        keep = 0;
                    } else if (crem < rem) {
                        int32_t h4 = (int32_t)isqrt64_in((uint64_t)crem);
                        int a = floor_div16(lt->x4 - h4 + 7), b = floor_div16(lt->x4 + h4 - 8);
                        if (a > lx0) lx0 = a;
                        if (b < lx1) lx1 = b;
                        keep = lx0 <= lx1;
                    }
                    if (keep && cone_on[li])
                        keep = cone_row(lt, cone_m[li], -dy, &lx0, &lx1);
                    if (check)
                        buf->check_fail += clip_check(lt, dy, ox0, ox1, keep ? lx0 : ox1 + 1, keep ? lx1 : ox1);
                    if (!keep)
                        continue;
                }
            }
            soft_n = use_band ? band_soft_n[li] : lt->soft_count;
            use_wdda = (use_band_wdda && lt->kind != PXL_LIGHT_DIR && lt->quad_count == 0);
            hard_n = use_wdda ? band_wdda_n[li] : (lt->quad_count + lt->wedge_count);
            has_sh = lt->cast_shadow && (hard_n > 0 || soft_n > 0);
            PXL_MARK(PXL_PROF_SHADE_OTHER);
            if (has_sh) {
                memset(sh_row + lx0, 255, (size_t)(lx1 - lx0 + 1));
                if (hard_n > 0)
                    raster_hard_shadows_row(lg, lt, buf, Y, lx0, lx1 + 1, sh_row,
                                            use_wdda ? &buf->band_wdda[band_wdda_off[li]] : NULL, hard_n);
                PXL_MARK(PXL_PROF_SH_HARD);
                if (soft_n > 0) {
                    raster_soft_shadows_row(lg, lt, Y, lx0, lx1 + 1, sh_row,
                                            use_band ? band_soft[li] : NULL, soft_n,
                                            (use_band_swdda && band_swdda_off[li] >= 0)
                                                ? &buf->band_swdda[band_swdda_off[li]] : NULL);
                    PXL_MARK(PXL_PROF_SH_SOFT);
                }
            }
            if (dbg == PXL_DBG_SHADOW) {
                if (has_sh) {
                    for (x = lx0; x <= lx1; x++)
                        if (sh_row[x] < dr_row[x])
                            dr_row[x] = sh_row[x];
                }
                continue;
            }

            if (lt->kind == PXL_LIGHT_DIR) {
                int32_t dLx = lt->dlx8, dLy = lt->dly8, dLz = lt->dlz8;
                int32_t dHx = lt->dhx8, dHy = lt->dhy8, dHz = lt->dhz8;
#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2
                if (simd_avx2 && lx1 - lx0 + 1 >= 8) {
                    static const PxlSpecTables st = { spec_lut, spec_min_idx, spec_thr, spec_flat_fast, spec_min_lz, spec_rcp };
                    lx0 += pxl_shade_dir_avx2(lg, lt, lx0, lx1, arow, nrow, sh_row,
                                              dr_row, dg_row, db_row, sr_row, sg_row, sb_row,
                                              &st, min_spec_idx_lo, has_sh, has_norm, has_spec);
                }
#endif
                for (x = lx0; x <= lx1; x++) {
                    uint32_t vis, nw, ndotl, w8;
                    uint8_t mid;
                    if (arow[x] == 0)
                        continue;
                    vis = has_sh ? sh_row[x] : 255u;
                    if (vis == 0)
                        continue;
                    nw = nrow[x];
                    mid = (uint8_t)(nw >> 24);
                    if (has_norm) {
                        int nx = (int)(int8_t)(nw & 0xFFu);
                        int ny = (int)(int8_t)((nw >> 8) & 0xFFu);
                        int nz = (int)((nw >> 16) & 0xFFu);
                        int dot = nx * dLx + ny * dLy + nz * dLz;
                        if (dot <= 0)
                            continue;
                        ndotl = (uint32_t)(dot + 63) / 127u;
                        if (ndotl > 256u) ndotl = 256u;
                    } else {
                        ndotl = dLz > 0 ? (uint32_t)dLz : 0u;
                        if (ndotl == 0)
                            continue;
                    }
                    w8 = (ndotl * vis + 127u) / 255u;
                    dr_row[x] = sat_add16(dr_row[x], ((uint32_t)lt->cr * w8 + 128u) >> 8);
                    dg_row[x] = sat_add16(dg_row[x], ((uint32_t)lt->cg * w8 + 128u) >> 8);
                    db_row[x] = sat_add16(db_row[x], ((uint32_t)lt->cb * w8 + 128u) >> 8);
                    if (has_spec && lg->mats[mid].spec_str > 0) {
                        int nx = (int)(int8_t)(nw & 0xFFu);
                        int ny = (int)(int8_t)((nw >> 8) & 0xFFu);
                        int nz = (int)((nw >> 16) & 0xFFu);
                        int nh = nx * dHx + ny * dHy + nz * dHz;
                        if (nh > 0) {
                            int idx = (nh * 255) / (127 * 256);
                            uint32_t spv, sw;
                            if (idx > 255) idx = 255;
                            spv = spec_lut[lg->mats[mid].spec_tier][idx];
                            if (spv > 0) {
                                sw = (spv * lg->mats[mid].spec_str * vis) >> 15;
                                sr_row[x] = sat_add16(sr_row[x], ((uint32_t)lt->cr * sw + 128u) >> 8);
                                sg_row[x] = sat_add16(sg_row[x], ((uint32_t)lt->cg * sw + 128u) >> 8);
                                sb_row[x] = sat_add16(sb_row[x], ((uint32_t)lt->cb * sw + 128u) >> 8);
                            }
                        }
                    }
                }
                PXL_MARK(PXL_PROF_DIR);
            } else {                            /* PXL_LIGHT_POINT or PXL_LIGHT_SPOT */
                int64_t dy = (int64_t)lt->y4 - yc4;
                int64_t dy2 = dy * dy;
                int64_t lz = lt->z4;
                int64_t lz2 = lz * lz;
                int is_spot = (lt->kind == PXL_LIGHT_SPOT);
                const int64_t *bk = (lg->lz_bk != NULL && li < lg->cap_lz_bk
                                     && lt->z4 >= 1 && lt->z4 <= 8000000 && lt->r4 <= 8000000)
                                  ? (lg->lz_bk + (size_t)li * 257) : NULL;
                /* Exact 64-bit Barrett division for floor((d2 * 256) / r4_sq) with 0 <= d2 < r4_sq < 2^42:
                   s = bitlen(r4_sq) + 13 <= 55, inv = floor(2^s / r4_sq); num * inv < 256 * 2^55 = 2^63 (no overflow)
                   and approximation error is < num / 2^s < 2^-5 < 1, so at most one +1 correction is bit-exact. */
                uint64_t r4_sq_u = (uint64_t)lt->r4_sq;
                int r4_bitlen = bitlen64(r4_sq_u);
                int r4_barrett = (r4_bitlen <= 42);
                int r4_shift = r4_barrett ? (r4_bitlen + 13) : 0;
                uint64_t r4_inv = r4_barrett ? ((1ull << r4_shift) / r4_sq_u) : 0u;
                if (lz == 0 && !has_norm)
                    continue;
                if (!is_spot && !has_norm && !has_spec && r4_barrett && bk != NULL) {
                    if (lt->falloff == 2) {
                        if (has_sh)
                            shade_point_flat_nospec_row(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                        arow, sh_row, dr_row, dg_row, db_row, 1, 2);
                        else
                            shade_point_flat_nospec_row(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                        arow, sh_row, dr_row, dg_row, db_row, 0, 2);
                    } else if (lt->falloff == 1) {
                        if (has_sh)
                            shade_point_flat_nospec_row(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                        arow, sh_row, dr_row, dg_row, db_row, 1, 1);
                        else
                            shade_point_flat_nospec_row(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                        arow, sh_row, dr_row, dg_row, db_row, 0, 1);
                    } else {
                        if (has_sh)
                            shade_point_flat_nospec_row(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                        arow, sh_row, dr_row, dg_row, db_row, 1, 3);
                        else
                            shade_point_flat_nospec_row(lt, lx0, lx1, dy2, r4_inv, r4_shift, bk,
                                                        arow, sh_row, dr_row, dg_row, db_row, 0, 3);
                    }
                    PXL_MARK(PXL_PROF_POINT);
                    continue;
                }
                if (fast_rows && bk != NULL && r4_barrett) {
                    PointRow pr;
                    pr.lg = lg;
                    pr.lt = lt;
                    pr.bk = bk;
                    pr.att = att_lut[att_kind(lt->falloff)];
                    pr.arow = arow;
                    pr.nrow = nrow;
                    pr.sh_row = sh_row;
                    pr.dr_row = dr_row;
                    pr.dg_row = dg_row;
                    pr.db_row = db_row;
                    pr.sr_row = sr_row;
                    pr.sg_row = sg_row;
                    pr.sb_row = sb_row;
                    pr.dy = dy;
                    pr.dy2 = dy2;
                    pr.lz2 = lz2;
                    pr.r4_inv = r4_inv;
                    pr.r4_shift = r4_shift;
                    pr.lx0 = lx0;
                    pr.lx1 = lx1;
                    pr.min_spec_idx_lo = min_spec_idx_lo;
                    pr.all_flat_min_lz = all_flat_min_lz;
                    shade_point_rows[(has_sh ? 8 : 0) + (is_spot ? 4 : 0) + (has_norm ? 2 : 0)
                                     + (has_spec ? 1 : 0)](&pr);
                    PXL_MARK(is_spot ? PXL_PROF_SPOT : PXL_PROF_POINT);
                    continue;
                }
                {
                int32_t cur_lz = 0;
                int64_t dx_cur = (int64_t)lt->x4 - ((int64_t)lx0 * 16 + 8);
                if (bk != NULL)
                    cur_lz = bsearch_lz(bk, dx_cur * dx_cur + dy2);
                for (x = lx0; x <= lx1; x++, dx_cur -= 16) {
                    int64_t dx, d2;
                    uint32_t vis, u, att, d3, nw, ndotl, w8;
                    int32_t Lx = 0, Ly = 0, Lz;
                    uint8_t mid;
                    if (arow[x] == 0)
                        continue;
                    vis = has_sh ? sh_row[x] : 255u;
                    if (vis == 0)
                        continue;
                    dx = dx_cur;
                    d2 = dx * dx + dy2;
                    if (d2 >= lt->r4_sq)
                        continue;
                    /* Zero-sqrt polynomial radial falloff hitting exact 0 at R */
                    if (r4_barrett) {
                        uint64_t num = (uint64_t)d2 << 8;
                        uint64_t q = (num * r4_inv) >> r4_shift;
                        q += ((q + 1u) * r4_sq_u <= num);
                        u = 256u - (uint32_t)q;
                    } else {
                        u = 256u - (uint32_t)(((uint64_t)d2 << 8) / r4_sq_u);
                    }
                    if (lt->falloff == 1)
                        att = u;
                    else if (lt->falloff == 3)
                        att = (((u * u) >> 8) * u) >> 8;
                    else
                        att = (u * u) >> 8;
                    if (att == 0)
                        continue;
                    if (is_spot && d2 > 0) {
                        uint32_t d2d = isqrt64_in((uint64_t)d2);
                        int32_t cos_a = (-(int32_t)dx * lt->sdx8 - (int32_t)dy * lt->sdy8) / (int32_t)d2d;
                        if (cos_a <= lt->cos_out8)
                            continue;
                        if (cos_a < lt->cos_in8) {
                            uint32_t t = (uint32_t)(((cos_a - lt->cos_out8) * 256) / (lt->cos_in8 - lt->cos_out8));
                            uint32_t sm = (t * t * (768u - 2u * t)) >> 16;
                            att = (att * sm) >> 8;
                            if (att == 0)
                                continue;
                        }
                    }
                    if (bk != NULL) {
                        while (cur_lz < 256 && d2 <= bk[cur_lz + 1])
                            cur_lz++;
                        while (cur_lz > 0 && d2 > bk[cur_lz])
                            cur_lz--;
                        Lz = cur_lz;
                        d3 = 0;                 /* computed lazily only when Lx, Ly are needed */
                    } else {
                        int64_t d3_sq = d2 + lz2;
                        d3 = d3_sq > 0 ? isqrt64_in((uint64_t)d3_sq) : 1u;
                        if (d3 == 0) d3 = 1u;
                        Lz = ((int32_t)lz * 256) / (int32_t)d3;
                    }
                    nw = nrow[x];
                    mid = (uint8_t)(nw >> 24);
                    {
                        uint8_t spec_str = has_spec ? lg->mats[mid].spec_str : 0;
                        int nx = (int)(int8_t)(nw & 0xFFu);
                        int ny = (int)(int8_t)((nw >> 8) & 0xFFu);
                        int nz = (int)((nw >> 16) & 0xFFu);
                        if (has_norm && (nx != 0 || ny != 0)) {
                            if (d3 == 0) {
                                d3 = isqrt64_in((uint64_t)(d2 + lz2));
                                if (d3 == 0) d3 = 1u;
                            }
                            Lx = ((int32_t)dx * 256) / (int32_t)d3;
                            Ly = ((int32_t)dy * 256) / (int32_t)d3;
                            {
                                int dot = nx * Lx + ny * Ly + nz * Lz;
                                if (dot <= 0)
                                    continue;
                                ndotl = (uint32_t)(dot + 63) / 127u;
                                if (ndotl > 256u) ndotl = 256u;
                            }
                        } else if (has_norm) {
                            int dot = nz * Lz;
                            if (dot <= 0)
                                continue;
                            ndotl = (uint32_t)(dot + 63) / 127u;
                            if (ndotl > 256u) ndotl = 256u;
                            if (spec_str > 0) {
                                uint8_t tier = lg->mats[mid].spec_tier;
                                /* Stage 1 flat-normal early out: Lz in [1, spec_min_lz[tier]) forces S >= spec_thr,
                                   skipping lazy isqrt64, Lx/Ly divisions, and the entire specular block below. */
                                if (spec_flat_fast[tier] && nz == 127 && (uint32_t)(Lz - 1) < 256u
                                    && Lz < spec_min_lz[tier]) {
                                    spec_str = 0;
                                    Lx = Ly = 0;
                                } else {
                                    if (d3 == 0) {
                                        d3 = isqrt64_in((uint64_t)(d2 + lz2));
                                        if (d3 == 0) d3 = 1u;
                                    }
                                    Lx = ((int32_t)dx * 256) / (int32_t)d3;
                                    Ly = ((int32_t)dy * 256) / (int32_t)d3;
                                }
                            } else {
                                Lx = Ly = 0;
                            }
                        } else {
                            ndotl = (uint32_t)Lz;
                            if (ndotl == 0)
                                continue;
                            if (spec_str > 0) {
                                uint8_t tier = lg->mats[mid].spec_tier;
                                if (spec_flat_fast[tier] && nx == 0 && ny == 0 && nz == 127
                                    && (uint32_t)(Lz - 1) < 256u && Lz < spec_min_lz[tier]) {
                                    spec_str = 0;
                                    Lx = Ly = 0;
                                } else {
                                    if (d3 == 0) {
                                        d3 = isqrt64_in((uint64_t)(d2 + lz2));
                                        if (d3 == 0) d3 = 1u;
                                    }
                                    Lx = ((int32_t)dx * 256) / (int32_t)d3;
                                    Ly = ((int32_t)dy * 256) / (int32_t)d3;
                                }
                            } else {
                                Lx = Ly = 0;
                            }
                        }
                        w8 = (((att * ndotl) >> 8) * vis + 127u) / 255u;
                        if (w8 == 0)
                            continue;
                        dr_row[x] = sat_add16(dr_row[x], ((uint32_t)lt->cr * w8 + 128u) >> 8);
                        dg_row[x] = sat_add16(dg_row[x], ((uint32_t)lt->cg * w8 + 128u) >> 8);
                        db_row[x] = sat_add16(db_row[x], ((uint32_t)lt->cb * w8 + 128u) >> 8);
                        if (spec_str > 0) {
                            int32_t hz = Lz + 256;
                            int nh = nx * Lx + ny * Ly + nz * hz;
                            uint8_t tier = lg->mats[mid].spec_tier;
                            /* Stage 2 flat-normal early out: idx = floor(255 * hz / hlen) with hlen = floor(sqrt(S)),
                               S = Lx^2 + Ly^2 + hz^2; highlight is zero iff S >= spec_thr[tier][Lz]. */
                            if (spec_flat_fast[tier] && nx == 0 && ny == 0 && nz == 127 && (uint32_t)Lz <= 256u
                                && (uint32_t)(Lx * Lx + Ly * Ly + hz * hz) >= spec_thr[tier][Lz]) {
                                /* no highlight */
                            }
                            /* Bit-exact early out: hlen >= hz always, so idx <= (nh*255)/(127*hz) */
                            else if (nh > 0 && (int64_t)nh * 255 >= (int64_t)spec_min_idx[tier] * 127 * hz) {
                                uint32_t hlen = isqrt32_in((uint32_t)(Lx * Lx + Ly * Ly + hz * hz));
                                int idx = hlen > 0 ? (nh * 255) / (127 * (int)hlen) : 0;
                                uint32_t spv;
                                if (idx > 255) idx = 255;
                                spv = spec_lut[tier][idx];
                                if (spv > 0) {
                                    uint32_t sw = ((((spv * spec_str) >> 7) * att) >> 8) * vis / 255u;
                                    sr_row[x] = sat_add16(sr_row[x], ((uint32_t)lt->cr * sw + 128u) >> 8);
                                    sg_row[x] = sat_add16(sg_row[x], ((uint32_t)lt->cg * sw + 128u) >> 8);
                                    sb_row[x] = sat_add16(sb_row[x], ((uint32_t)lt->cb * sw + 128u) >> 8);
                                }
                            }
                        }
                    }
                }
                }
                PXL_MARK(is_spot ? PXL_PROF_SPOT : PXL_PROF_POINT);
            }
        }

        /* Combine accumulated lighting with albedo + emissive + debug views for row Y */
        PXL_MARK(PXL_PROF_SHADE_OTHER);
        if (dbg == PXL_DBG_SHADOW) {
            for (x = rx0; x <= rx1; x++) {
                uint32_t a = arow[x] >> 24;
                if (a == 0)
                    continue;
                {
                    uint32_t v = dr_row[x];
                    uint32_t rr = (v * a + 127u) / 255u;
                    uint32_t gg = (v * a + 127u) / 255u;
                    uint32_t bb = ((v < 220u ? v + 35u : 255u) * a + 127u) / 255u;
                    arow[x] = (a << 24) | (rr << 16) | (gg << 8) | bb;
                }
            }
        } else if (dbg == PXL_DBG_LIGHTMAP) {
            for (x = rx0; x <= rx1; x++) {
                uint32_t a = arow[x] >> 24;
                if (a == 0)
                    continue;
                {
                    uint32_t dr = dr_row[x], dg = dg_row[x], db = db_row[x];
                    if (qlut != NULL) {
                        dr = qlut[dr < 256u ? dr : 256u];
                        dg = qlut[dg < 256u ? dg : 256u];
                        db = qlut[db < 256u ? db : 256u];
                    } else if (quant_q >= 2u) {
                        dr = quant_chan_calc(dr, quant_q);
                        dg = quant_chan_calc(dg, quant_q);
                        db = quant_chan_calc(db, quant_q);
                    }
                    dr = (dr * a + 128u) >> 8;
                    dg = (dg * a + 128u) >> 8;
                    db = (db * a + 128u) >> 8;
                    if (dr > 255u) dr = 255u;
                    if (dg > 255u) dg = 255u;
                    if (db > 255u) db = 255u;
                    arow[x] = (a << 24) | (dr << 16) | (dg << 8) | db;
                }
            }
        } else {
            int cx = rx0;
#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2
            if (simd_avx2 && quant_q < 2u && !has_mat_emissive && rx1 - cx + 1 >= 8)
                cx += pxl_combine_row_avx2(cx, rx1, arow, erow, dr_row, dg_row, db_row,
                                           sr_row, sg_row, sb_row, has_spec, erow != NULL);
#endif
            for (x = cx; x <= rx1; x++) {
                uint32_t alb = arow[x], a = alb >> 24;
                uint32_t em_px = erow != NULL ? erow[x] : 0;
                if (a == 0 && em_px == 0)
                    continue;
                {
                    uint32_t pr = (alb >> 16) & 0xFFu, pg = (alb >> 8) & 0xFFu, pb = alb & 0xFFu;
                    uint32_t dr = dr_row[x], dg = dg_row[x], db = db_row[x];
                    uint8_t mid = (uint8_t)(nrow[x] >> 24);
                    uint8_t em = lg->mats[mid].emissive;
                    uint32_t lr, lgc, lb;
                    if (qlut != NULL) {
                        dr = qlut[dr < 256u ? dr : 256u];
                        dg = qlut[dg < 256u ? dg : 256u];
                        db = qlut[db < 256u ? db : 256u];
                    } else if (quant_q >= 2u) {
                        dr = quant_chan_calc(dr, quant_q);
                        dg = quant_chan_calc(dg, quant_q);
                        db = quant_chan_calc(db, quant_q);
                    }
                    lr = (pr * dr + 128u) >> 8;
                    lgc = (pg * dg + 128u) >> 8;
                    lb = (pb * db + 128u) >> 8;
                    if (lr > a) lr = a;
                    if (lgc > a) lgc = a;
                    if (lb > a) lb = a;
                    if (em > 0) {
                        uint32_t ie = 255u - em;
                        lr = (lr * ie + pr * em + 127u) / 255u;
                        lgc = (lgc * ie + pg * em + 127u) / 255u;
                        lb = (lb * ie + pb * em + 127u) / 255u;
                    }
                    if (has_spec && a > 0) {
                        lr += ((uint32_t)sr_row[x] * a + 128u) >> 8;
                        lgc += ((uint32_t)sg_row[x] * a + 128u) >> 8;
                        lb += ((uint32_t)sb_row[x] * a + 128u) >> 8;
                    }
                    if (em_px != 0) {
                        uint32_t ea = em_px >> 24;
                        lr += (em_px >> 16) & 0xFFu;
                        lgc += (em_px >> 8) & 0xFFu;
                        lb += em_px & 0xFFu;
                        a += ea;
                        if (a > 255u) a = 255u;
                    }
                    if (lr > 255u) lr = 255u;
                    if (lgc > 255u) lgc = 255u;
                    if (lb > 255u) lb = 255u;
                    arow[x] = (a << 24) | (lr << 16) | (lgc << 8) | lb;
                }
            }
        }
        PXL_MARK(PXL_PROF_COMBINE);
    }
    PXL_FLUSH();
}

/* ---------------------------------------------------------------- analytic shape normals */

uint32_t pxl_sample_dome(double gi, double gj, double gw, double gh, int is_circle, double strength) {
    double rx = gw * 0.5, ry = gh * 0.5;
    double nx, ny, nz, r2;
    (void)is_circle;
    if (!(rx > 0.5 && ry > 0.5))
        return PXL_FLAT_NORM;
    nx = ((gi + 0.5) - rx) / rx;
    ny = ((gj + 0.5) - ry) / ry;
    r2 = nx * nx + ny * ny;
    if (r2 >= 0.999) {
        double l = sqrt(r2);
        nx /= l;
        ny /= l;
        nz = 0.05;
    } else
        nz = sqrt(1.0 - r2);
    return pxl_pack_normal_d(nx * strength, ny * strength, nz, 0);
}

uint32_t pxl_sample_bevel_analytic(double gi, double gj, double gw, double gh, int shape_kind, double corner_r,
                                   double depth, double strength) {
    /* shape_kind: 0 = Circle, 1 = Rect, 2 = RoundRect */
    double cx = gw * 0.5, cy = gh * 0.5;
    double px = gi + 0.5, py = gj + 0.5;
    double nx = 0.0, ny = 0.0, edge_d;
    if (!(depth > 0.25))
        return PXL_FLAT_NORM;
    if (shape_kind == 0) {                      /* Circle */
        double r = cx < cy ? cx : cy;
        double dx = px - cx, dy = py - cy, d = hypot(dx, dy);
        edge_d = r - d;
        if (edge_d >= depth || d < 1e-6)
            return PXL_FLAT_NORM;
        if (edge_d < 0.0) edge_d = 0.0;
        {
            double t = 1.0 - edge_d / depth;    /* 0 at inner bevel edge -> 1 at rim */
            double slope = t * strength;
            return pxl_pack_normal_d((dx / d) * slope, (dy / d) * slope, 1.0, 0);
        }
    }
    if (shape_kind == 2 && corner_r > 0.5) {    /* RoundRect signed distance */
        double bx = cx - corner_r, by = cy - corner_r;
        double dx = fabs(px - cx) - bx, dy = fabs(py - cy) - by;
        double sgn_x = px < cx ? -1.0 : 1.0, sgn_y = py < cy ? -1.0 : 1.0;
        if (dx > 0.0 && dy > 0.0) {
            double cd = hypot(dx, dy);
            edge_d = corner_r - cd;
            if (edge_d >= depth || cd < 1e-6)
                return PXL_FLAT_NORM;
            nx = sgn_x * (dx / cd);
            ny = sgn_y * (dy / cd);
        } else {
            double dl = px, dr = gw - px, dt = py, db = gh - py;
            edge_d = dl;
            nx = -1.0; ny = 0.0;
            if (dr < edge_d) { edge_d = dr; nx = 1.0; ny = 0.0; }
            if (dt < edge_d) { edge_d = dt; nx = 0.0; ny = -1.0; }
            if (db < edge_d) { edge_d = db; nx = 0.0; ny = 1.0; }
            if (edge_d >= depth)
                return PXL_FLAT_NORM;
        }
        if (edge_d < 0.0) edge_d = 0.0;
        {
            double t = 1.0 - edge_d / depth;
            return pxl_pack_normal_d(nx * t * strength, ny * t * strength, 1.0, 0);
        }
    }
    /* Rect: smooth blended bevel along all 4 sides & 45-degree miter corners */
    {
        double dl = px, dr = gw - px, dt = py, db = gh - py;
        double sx = 0.0, sy = 0.0;
        if (dl < depth) sx -= (1.0 - dl / depth);
        if (dr < depth) sx += (1.0 - dr / depth);
        if (dt < depth) sy -= (1.0 - dt / depth);
        if (db < depth) sy += (1.0 - db / depth);
        if (sx == 0.0 && sy == 0.0)
            return PXL_FLAT_NORM;
        return pxl_pack_normal_d(sx * strength, sy * strength, 1.0, 0);
    }
}

/* ---------------------------------------------------------------- NormalMap loaders & generators */

PxlNormalMap *pxl_nmap_from_rgba(const uint8_t *rgba, int w, int h, int flip_y) {
    /* Straight RGB tangent-space normal map -> screen-oriented packed normals.
       OpenGL default (flip_y=0): R=+right, G=+up(-Y screen), B=+out(+Z).
       DirectX (flip_y=1): R=+right, G=+down(+Y screen), B=+out(+Z). */
    PxlNormalMap *nm;
    uint32_t *pix;
    size_t i, n = (size_t)w * (size_t)h;
    if (w <= 0 || h <= 0)
        return NULL;
    nm = (PxlNormalMap *)calloc(1, sizeof(PxlNormalMap));
    pix = (uint32_t *)malloc(n * sizeof(uint32_t));
    if (nm == NULL || pix == NULL) {
        free(nm);
        free(pix);
        return NULL;
    }
    for (i = 0; i < n; i++) {
        const uint8_t *q = rgba + i * 4;
        double nx = ((double)q[0] - 128.0) / 127.0;
        double ny = ((double)q[1] - 128.0) / 127.0;
        double nz = ((double)q[2] - 128.0) / 127.0;
        if (!flip_y)
            ny = -ny;                           /* OpenGL +Y up -> screen +Y down */
        if (nz < 0.02)
            nz = 0.02;
        pix[i] = pxl_pack_normal_d(nx, ny, nz, 0);
    }
    nm->w = w;
    nm->h = h;
    nm->pix = pix;
    nm->refs = 1;
    nm->flip_y = flip_y ? 1 : 0;
    return nm;
}

PxlNormalMap *pxl_nmap_from_argb(const uint32_t *argb, int w, int h, int flip_y) {
    PxlNormalMap *nm;
    uint32_t *pix;
    size_t i, n = (size_t)w * (size_t)h;
    if (w <= 0 || h <= 0)
        return NULL;
    nm = (PxlNormalMap *)calloc(1, sizeof(PxlNormalMap));
    pix = (uint32_t *)malloc(n * sizeof(uint32_t));
    if (nm == NULL || pix == NULL) {
        free(nm);
        free(pix);
        return NULL;
    }
    for (i = 0; i < n; i++) {
        uint32_t v = argb[i];
        if ((v >> 24) == 0) {
            pix[i] = PXL_FLAT_NORM;
        } else {
            double nx = ((double)((v >> 16) & 0xFFu) - 128.0) / 127.0;
            double ny = ((double)((v >> 8) & 0xFFu) - 128.0) / 127.0;
            double nz = ((double)(v & 0xFFu) - 128.0) / 127.0;
            if (!flip_y)
                ny = -ny;
            if (nz < 0.02)
                nz = 0.02;
            pix[i] = pxl_pack_normal_d(nx, ny, nz, 0);
        }
    }
    nm->w = w;
    nm->h = h;
    nm->pix = pix;
    nm->refs = 1;
    nm->flip_y = flip_y ? 1 : 0;
    return nm;
}

PxlNormalMap *pxl_nmap_from_height(const double *hfield, int w, int h, double strength) {
    /* 3x3 Sobel gradient on clamped-edge height field (0..1) -> screen-oriented normal map */
    PxlNormalMap *nm;
    uint32_t *pix;
    int y, x;
    if (w <= 0 || h <= 0)
        return NULL;
    nm = (PxlNormalMap *)calloc(1, sizeof(PxlNormalMap));
    pix = (uint32_t *)malloc((size_t)w * (size_t)h * sizeof(uint32_t));
    if (nm == NULL || pix == NULL) {
        free(nm);
        free(pix);
        return NULL;
    }
    for (y = 0; y < h; y++) {
        int ym = y > 0 ? y - 1 : 0;
        int yp = y + 1 < h ? y + 1 : h - 1;
        for (x = 0; x < w; x++) {
            int xm = x > 0 ? x - 1 : 0;
            int xp = x + 1 < w ? x + 1 : w - 1;
            double tl = hfield[(size_t)ym * (size_t)w + (size_t)xm];
            double tc = hfield[(size_t)ym * (size_t)w + (size_t)x];
            double tr = hfield[(size_t)ym * (size_t)w + (size_t)xp];
            double ml = hfield[(size_t)y * (size_t)w + (size_t)xm];
            double mr = hfield[(size_t)y * (size_t)w + (size_t)xp];
            double bl = hfield[(size_t)yp * (size_t)w + (size_t)xm];
            double bc = hfield[(size_t)yp * (size_t)w + (size_t)x];
            double br = hfield[(size_t)yp * (size_t)w + (size_t)xp];
            /* Screen +Y down: slope dh/dx, dh/dy -> surface normal is (-dh/dx, -dh/dy, 1) */
            double gx = (tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl);
            double gy = (bl + 2.0 * bc + br) - (tl + 2.0 * tc + tr);
            pix[(size_t)y * (size_t)w + (size_t)x] = pxl_pack_normal_d(-gx * strength, -gy * strength, 1.0, 0);
        }
    }
    nm->w = w;
    nm->h = h;
    nm->pix = pix;
    nm->refs = 1;
    return nm;
}

PxlNormalMap *pxl_nmap_from_alpha_bevel(const uint8_t *alpha_mask, int w, int h, double depth, double strength) {
    /* 2-pass Chamfer (3-4) interior distance transform -> smooth dome height profile -> Sobel normal map.
       Zero-artist-effort 3D relief for DotMap, Image, Sprite, and arbitrary Shape silhouettes! */
    int *dist;
    double *hf;
    PxlNormalMap *nm;
    int y, x, big = (w + h) * 8;
    double d_lim = depth > 0.5 ? depth : 1.0;
    if (w <= 0 || h <= 0)
        return NULL;
    dist = (int *)malloc((size_t)w * (size_t)h * sizeof(int));
    hf = (double *)malloc((size_t)w * (size_t)h * sizeof(double));
    if (dist == NULL || hf == NULL) {
        free(dist);
        free(hf);
        return NULL;
    }
    /* Initialize: transparent pixels & outer border pixels have distance 0; opaque interior starts at big */
    for (y = 0; y < h; y++) {
        for (x = 0; x < w; x++) {
            size_t idx = (size_t)y * (size_t)w + (size_t)x;
            if (alpha_mask[idx] < 128)
                dist[idx] = 0;
            else if (x == 0 || y == 0 || x == w - 1 || y == h - 1)
                dist[idx] = 3;                  /* 1 pixel inside texture edge */
            else
                dist[idx] = big;
        }
    }
    /* Forward pass (3 orthogonal, 4 diagonal) */
    for (y = 0; y < h; y++) {
        for (x = 0; x < w; x++) {
            size_t idx = (size_t)y * (size_t)w + (size_t)x;
            int d = dist[idx];
            if (d == 0)
                continue;
            if (x > 0 && dist[idx - 1] + 3 < d) d = dist[idx - 1] + 3;
            if (y > 0) {
                size_t up = idx - (size_t)w;
                if (dist[up] + 3 < d) d = dist[up] + 3;
                if (x > 0 && dist[up - 1] + 4 < d) d = dist[up - 1] + 4;
                if (x + 1 < w && dist[up + 1] + 4 < d) d = dist[up + 1] + 4;
            }
            dist[idx] = d;
        }
    }
    /* Backward pass */
    for (y = h - 1; y >= 0; y--) {
        for (x = w - 1; x >= 0; x--) {
            size_t idx = (size_t)y * (size_t)w + (size_t)x;
            int d = dist[idx];
            if (d == 0)
                continue;
            if (x + 1 < w && dist[idx + 1] + 3 < d) d = dist[idx + 1] + 3;
            if (y + 1 < h) {
                size_t dn = idx + (size_t)w;
                if (dist[dn] + 3 < d) d = dist[dn] + 3;
                if (x > 0 && dist[dn - 1] + 4 < d) d = dist[dn - 1] + 4;
                if (x + 1 < w && dist[dn + 1] + 4 < d) d = dist[dn + 1] + 4;
            }
            dist[idx] = d;
        }
    }
    /* Map distance (divided by 3) to rounded quarter-circle bevel height [0..1] */
    for (y = 0; y < h; y++) {
        for (x = 0; x < w; x++) {
            size_t idx = (size_t)y * (size_t)w + (size_t)x;
            double dpx = (double)dist[idx] / 3.0;
            if (dpx <= 0.0)
                hf[idx] = 0.0;
            else if (dpx >= d_lim)
                hf[idx] = 1.0;
            else {
                double u = 1.0 - dpx / d_lim;
                hf[idx] = sqrt(1.0 - u * u);    /* smooth circular bevel profile */
            }
        }
    }
    free(dist);
    nm = pxl_nmap_from_height(hf, w, h, strength * 0.25);
    free(hf);
    return nm;
}

void pxl_nmap_free(PxlNormalMap *nm) {
    if (nm == NULL)
        return;
    free(nm->pix);
    free(nm->path);
    free(nm);
}
