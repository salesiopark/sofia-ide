/* Internal interface shared between px_light.c (scalar baseline + dispatch) and px_light_avx2.c (-mavx2).
   Not part of the public host API. */
#ifndef PX_LIGHT_INTERNAL_H
#define PX_LIGHT_INTERNAL_H

#include <stddef.h>
#include <stdint.h>

#include "px_light.h"

#define PXL_QUANT_MAX     32
#define PXL_SOFT_RCP_MAX  4096
#define PXL_D3_RCP_MAX    16384
#define PXL_SPEC_HLEN_MAX 627

#if defined(PXL_HAS_AVX2) && PXL_HAS_AVX2

typedef struct PxlSpecTables {
    const uint8_t (*spec_lut)[256];
    const int *spec_min_idx;
    const uint32_t (*spec_thr)[257];
    const uint8_t *spec_flat_fast;
    const int *spec_min_lz;
    const uint64_t *spec_rcp;
} PxlSpecTables;

/* Soft-shadow 8-wide AVX2 inner loops (bit-exact with scalar raster_soft_one_side / raster_soft_penumbra_fast).
   Return the number of pixels processed (all n pixels via idempotent overlapping tail, or 0 if span exceeds fast range). */
int pxl_raster_soft_one_side_avx2(int x, int end, int64_t sd, int64_t ds, int64_t t, int64_t dt,
                                  int64_t k, uint32_t opacity, const uint32_t *soft_rcp, uint8_t *row);

int pxl_raster_soft_penumbra_fast_avx2(int x, int x_end,
                                       int64_t tL_num, int64_t tL_step,
                                       int64_t tR_num, int64_t tR_step,
                                       int64_t sdL_num, int64_t sdL_step,
                                       int64_t sdR_num, int64_t sdR_step,
                                       int64_t kL, int64_t kR, uint32_t opacity,
                                       const uint32_t *soft_rcp, uint8_t *sh_row);

/* Point light 8-wide AVX2 inner loops (bit-exact with scalar shade_point_flat_nospec_row / shade_point_row).
   Return the number of pixels processed (multiple of 8; 0 if span/light exceeds 32-bit fast range). */
int pxl_shade_point_flat_nospec_avx2(const PxlLight *lt, int lx0, int lx1, int64_t dy2,
                                     uint64_t r4_inv, int r4_shift, const int64_t *bk,
                                     const uint32_t *arow, const uint8_t *sh_row,
                                     uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                     int has_sh, int falloff, int32_t *io_cur_lz);

int pxl_shade_point_norm_avx2(const PxlLitGroup *lg, const PxlLight *lt,
                              int lx0, int lx1, int64_t dy, int64_t dy2, int64_t lz2,
                              uint64_t r4_inv, int r4_shift,
                              const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                              uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                              uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                              const uint32_t *soft_rcp, const uint32_t *d3_rcp_hi,
                              const PxlSpecTables *spec_tbl, int min_spec_idx_lo,
                              int has_sh, int has_spec);

int pxl_shade_point_flat_spec_avx2(const PxlLitGroup *lg, const PxlLight *lt,
                                   int lx0, int lx1, int64_t dy, int64_t dy2, int64_t lz2,
                                   uint64_t r4_inv, int r4_shift, const int64_t *bk,
                                   const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                                   uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                                   uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                                   const uint32_t *soft_rcp, const uint32_t *d3_rcp_hi,
                                   const PxlSpecTables *spec_tbl, int all_flat_min_lz,
                                   int has_sh, int32_t *io_cur_lz);

int pxl_shade_dir_avx2(const PxlLitGroup *lg, const PxlLight *lt, int lx0, int lx1,
                       const uint32_t *arow, const uint32_t *nrow, const uint8_t *sh_row,
                       uint16_t *dr_row, uint16_t *dg_row, uint16_t *db_row,
                       uint16_t *sr_row, uint16_t *sg_row, uint16_t *sb_row,
                       const PxlSpecTables *spec_tbl, int min_spec_idx_lo,
                       int has_sh, int has_norm, int has_spec);

int pxl_combine_row_avx2(int rx0, int rx1, uint32_t *arow, const uint32_t *erow,
                         const uint16_t *dr_row, const uint16_t *dg_row, const uint16_t *db_row,
                         const uint16_t *sr_row, const uint16_t *sg_row, const uint16_t *sb_row,
                         int has_spec, int has_em);

#endif /* PXL_HAS_AVX2 */

#endif
