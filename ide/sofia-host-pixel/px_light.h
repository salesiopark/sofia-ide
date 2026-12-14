/* Stage 3 lighting for module pixel: Group-scoped per-band deferred Normal Mapping + 2D Dynamic Shadows.
   No SDL and no Sofia VM dependencies here; px_dobj.c manages display objects and passes plain C frame data.
   All per-pixel band work uses pure integer / fixed-point math and precomputed LUTs for bit-exact determinism
   across thread counts (1 vs N workers) and between the banded renderer and the OOM fallback. */
#ifndef PX_LIGHT_H
#define PX_LIGHT_H

#include <stddef.h>
#include <stdint.h>

#define PXL_MAX_LIGHTS 32               /* deterministic cap of on-screen lights per lit Group (off-screen ones are
                                           culled before they count) */
#define PXL_MAX_OCCS 4096               /* deterministic cap of active occluders per lit Group (grown on demand) */
#define PXL_MAX_MATS 256                /* material table entries per lit Group (index 0 = default flat) */
#define PXL_MAX_SHADOW_QUADS 1024       /* deterministic cap of hard-shadow quads / wedges per shadow-casting light */
#define PXL_MAX_SOFT_OCCS 256           /* deterministic cap of soft-penumbra occluders per light */
#define PXL_MAX_POLY_VERTS 16           /* max vertices in a normalized convex occluder hull */
#define PXL_MAX_SEGS 16384              /* max segments in a standalone Occluder (and px.occludersFromGrid) */

/* Packed normal word: bits 0..7 = int8 nx (-127..127), bits 8..15 = int8 ny (-127..127, +Y down),
   bits 16..23 = uint8 nz (0..127, +Z toward viewer), bits 24..31 = uint8 mat_id (0..255). */
#define PXL_PACK_NORM(nx, ny, nz, mid)                                                                        \
    (((uint32_t)(uint8_t)(int8_t)(nx)) | ((uint32_t)(uint8_t)(int8_t)(ny) << 8)                               \
     | ((uint32_t)(uint8_t)(nz) << 16) | ((uint32_t)(uint8_t)(mid) << 24))
#define PXL_FLAT_NORM PXL_PACK_NORM(0, 0, 127, 0)

enum { PXL_LIGHT_POINT = 0, PXL_LIGHT_SPOT = 1, PXL_LIGHT_DIR = 2 };
enum { PXL_OCC_BOX = 0, PXL_OCC_CIRCLE = 1, PXL_OCC_POLY = 2, PXL_OCC_SEGMENTS = 3 };
enum { PXL_NORM_NONE = 0, PXL_NORM_MAP = 1, PXL_NORM_DOME = 2, PXL_NORM_BEVEL = 3 };
enum { PXL_DBG_NONE = 0, PXL_DBG_ALBEDO = 1, PXL_DBG_NORMAL = 2, PXL_DBG_LIGHTMAP = 3, PXL_DBG_SHADOW = 4 };

/* Reference-counted normal map texture (tangent-space screen-oriented packed normals: nx, ny, nz, 0). */
typedef struct PxlNormalMap {
    int w, h;
    uint32_t *pix;                      /* w * h packed normals (PXL_PACK_NORM(nx, ny, nz, 0)) */
    int refs;
    char *path;                         /* NULL for procedural/DotMap normal maps; cached path otherwise */
    int flip_y;
    struct PxlNormalMap *prev, *next;
} PxlNormalMap;

/* Per-group material table entry (indexed by 8-bit mat_id in G-buffer normal word). */
typedef struct PxlMat {
    uint8_t spec_str;                   /* 0..255 (128 = 1.0, 255 = ~2.0 specular multiplier) */
    uint8_t spec_tier;                  /* 0..5 -> shininess 4, 8, 16, 32, 64, 128 */
    uint8_t emissive;                   /* 0..255 (0 = fully lit, 255 = fully self-lit/unlit) */
    uint8_t pad;
} PxlMat;

/* Quantized 28.4 fixed-point convex shadow quad for scanline interval extraction. */
typedef struct PxlShadowQuad {
    int32_t vx[4], vy[4];               /* 28.4 fixed-point screen vertices (ordered around convex quad) */
    int16_t y0, y1;                     /* inclusive integer screen Y bounds */
    uint8_t opacity;                    /* 1..255 shadow opacity */
} PxlShadowQuad;

/* One boundary of a wedge: points X (28.4) with a * (X.x - ox4) + b * (X.y - oy4) >= 0 are inside. */
typedef struct PxlHalfPlane {
    int32_t ox4, oy4;                   /* a point on the boundary line (28.4) */
    int32_t a, b;                       /* inward normal, any scale (differences of 28.4 coordinates) */
} PxlHalfPlane;

/* Convex region cut by up to 3 half-planes, rasterized row by row in exact 64-bit integers. A point / spot light's
   shadow behind an edge is unbounded (near edge + two rays from the light), so it never ends short of the light's
   reach however wide the edge or close the light. */
typedef struct PxlWedge {
    PxlHalfPlane hp[3];
    int nhp;
    int16_t y0, y1;                     /* inclusive screen rows that can hold any of it (inside the light's box) */
    uint8_t opacity;                    /* 1..255 shadow opacity */
} PxlWedge;

/* Precomputed analytic soft-shadow penumbra data for one convex occluder & one soft light. */
typedef struct PxlSoftOcc {
    /* DirLight: outer penumbra bounding quad (28.4) for fast per-row span culling */
    PxlShadowQuad outer;
    /* Point / spot light: outer penumbra wedge (near edge + outer rays; near edge only when they open 180 deg or
       more) and inner hard-umbra wedge (near edge + inner rays; has_umbra = 1 when it is used) */
    PxlWedge wouter, wumbra;
    int has_umbra;
    /* Silhouette vertices V_left, V_right (28.4) and unit rays uL, uR (16.16) pointing away from light */
    int32_t vlx4, vly4, vrx4, vry4;
    int32_t ulx16, uly16, urx16, ury16;
    /* 16.16 slope k = softness / |L - V| (for DirLight: tan(softAngle)), and near-edge plane */
    int32_t k_left16, k_right16;
    /* Near clipping half-plane separating illuminated body from shadow cone: (nx*(x-px)+ny*(y-py)) >= 0 */
    int32_t near_ax4, near_ay4, near_nx16, near_ny16;
    /* Optional back-face convex polygon vertices (28.4) when self_shadow == 0, to keep occluder top unshadowed */
    int32_t hull_x4[PXL_MAX_POLY_VERTS], hull_y4[PXL_MAX_POLY_VERTS];
    int32_t bx0_4, bx1_4, by0_4, by1_4; /* body AABB in 28.4 for fast point_in_soft_body rejection */
    int hull_n;
    int is_circle;
    int32_t cx4, cy4, cr4;
    uint8_t self_shadow;
    uint8_t opacity;
    uint8_t is_dir;
    int32_t max_dist4;                  /* DirLight finite reach in 28.4; 0 = infinite */
} PxlSoftOcc;

/* Preprocessed light for one frame inside a lit Group (all geometry quantized to 28.4 fixed-point). */
typedef struct PxlLight {
    uint8_t kind;                       /* PXL_LIGHT_POINT, _SPOT, _DIR */
    uint8_t cast_shadow;
    uint8_t falloff;                    /* 1 = linear, 2 = quad (default), 3 = cubic */
    uint8_t pad;
    uint32_t mask;
    /* Color * intensity in 8.8 fixed-point per channel (256 = 1.0, clamped to 65535) */
    uint16_t cr, cg, cb;
    /* Point / Spot screen-space position & radius & height in 28.4 fixed-point */
    int32_t x4, y4, z4, r4;
    int64_t r4_sq;
    int16_t bx0, bx1, by0, by1;         /* screen pixel bounding box */
    /* Spot cone direction (8.8 unit) and cos(inner/2), cos(outer/2) in 8.8 */
    int32_t sdx8, sdy8, cos_in8, cos_out8;
    /* DirLight unit direction toward light (8.8: 256 = 1.0) & half-vector (8.8) */
    int32_t dlx8, dly8, dlz8;
    int32_t dhx8, dhy8, dhz8;
    double dir_cot_elev;                /* cot(elevation) for finite occluder-height shadows */
    double softness;                    /* px radius (point/spot) or deg (dir) */
    /* Precomputed shadow geometry slice into parent PxlLitGroup pools */
    int quad_first, quad_count;         /* DirLight hard-shadow quads */
    int wedge_first, wedge_count;       /* point / spot hard-shadow wedges */
    int soft_first, soft_count;
} PxlLight;

/* Preprocessed occluder in screen coordinates for one frame inside a lit Group. */
typedef struct PxlOcc {
    uint8_t shape;                      /* PXL_OCC_POLY (convex hull), PXL_OCC_CIRCLE, PXL_OCC_SEGMENTS */
    uint8_t self_shadow;
    uint8_t opacity;
    uint8_t one_sided;                  /* PXL_OCC_SEGMENTS from a grid: each segment's outward normal is (dy, -dx),
                                           so it casts like a polygon edge (back-facing ones unless selfShadow) */
    uint32_t mask;
    double height;                      /* for DirLight finite shadow length */
    double bx0, by0, bx1, by1;          /* screen AABB */
    /* PXL_OCC_POLY: convex hull in positive-area screen winding (x, y in double during pre-pass) */
    double vx[PXL_MAX_POLY_VERTS], vy[PXL_MAX_POLY_VERTS];
    int nverts;
    /* PXL_OCC_CIRCLE */
    double cx, cy, cr;
    /* PXL_OCC_SEGMENTS: slice into PxlLitGroup.segs (x0,y0,x1,y1 quads) */
    int seg_first, seg_count;
} PxlOcc;

typedef struct PxlSeg {
    double x0, y0, x1, y1;
} PxlSeg;

/* Per-frame compiled state of one active lit Group (indexed by lit_id on OP_LIT_BEGIN/END). */
typedef struct PxlLitGroup {
    uint32_t ambient;                   /* 0x00RRGGBB */
    uint8_t quantize;                   /* 0 = off, 2..32 */
    uint8_t debug_mode;                 /* PXL_DBG_NONE .. PXL_DBG_SHADOW */
    int has_normal_tex;                 /* 1 if any drawn Part inside writes non-flat normals */
    int has_spec;                       /* 1 if any material has spec_str > 0 */
    int has_emissive_blend;             /* 1 if any child uses BLEND_ADD / BLEND_SCREEN inside lit group */
    int nlights_total;                  /* before cap */
    int nlights_culled;
    PxlMat mats[PXL_MAX_MATS];
    int nmats;
    PxlLight lights[PXL_MAX_LIGHTS];
    int nlights;
    PxlOcc *occs;                       /* grown by pxl_litgroup_occ_slot() up to PXL_MAX_OCCS */
    int noccs, capoccs;
    int noccs_total;                    /* before cap */
    PxlSeg *segs;
    int nsegs, capsegs;
    PxlShadowQuad *quads;
    int nquads, capquads;
    PxlWedge *wedges;
    int nwedges, capwedges;
    PxlSoftOcc *softs;
    int nsofts, capsofts;
    int64_t *lz_bk;                     /* per-light Lz step thresholds: nlights * 257 entries (heap, NULL on OOM) */
    int cap_lz_bk;
    int16_t gx0, gx1, gy0, gy1;         /* union screen box of lit group children */
} PxlLitGroup;

/* Row span for interval-merged hard shadows. */
typedef struct PxlSpan {
    int16_t x0, x1;                     /* half-open [x0, x1) */
    uint8_t opacity;
} PxlSpan;

/* Exact incremental per-row DDA for one half-plane / wedge (zero divisions per row inside a band). */
typedef struct PxlHpDDA {
    int64_t q, r, dq, dr, D;
    int8_t sign;                        /* +1: lower bound (a > 0), -1: upper bound (a < 0), 0: horizontal (a == 0) */
} PxlHpDDA;

typedef struct PxlWedgeDDA {
    PxlHpDDA hp[3];
    int16_t y0, y1;
    int16_t next_y;                     /* next Y for which hp[] holds exact state */
    uint8_t nhp;
    uint8_t opacity;
} PxlWedgeDDA;

/* SOFIA_PIXEL_PROFILE (px_dobj.c reports them): a drawing worker's CPU ticks (pxl_tick) per section of the band
   work. The first ones pxl_shade_band measures itself, the last ones px_dobj.c around it. */
enum {
    PXL_PROF_SH_HARD,                   /* hard shadow spans of a light's row */
    PXL_PROF_SH_SOFT,                   /* soft (penumbra) shadows of a light's row */
    PXL_PROF_DIR,                       /* DirLight shading */
    PXL_PROF_POINT,                     /* PointLight shading */
    PXL_PROF_SPOT,                      /* SpotLight shading */
    PXL_PROF_COMBINE,                   /* light x albedo + specular + emissive (and the debug views' pass) */
    PXL_PROF_SHADE_OTHER,               /* the rest of pxl_shade_band: band pre-filter, ambient, row spans */
    PXL_PROF_GBUF,                      /* drawing a lit group's children into the G-buffer (pxl_band_begin too) */
    PXL_PROF_LITCOMP,                   /* the shaded band composited onto its parent */
    PXL_PROF_BAND,                      /* all a worker did for its bands (the rest: unlit drawing, layers) */
    PXL_PROF_N
};

/* PXL_COUNT 1 (a measuring build only, never the product: build/bench/pxbench.py patches it in): pixel counts of
   the general point / spot row and the soft shadows, reported with SOFIA_PIXEL_PROFILE=1. */
#ifndef PXL_COUNT
#define PXL_COUNT 0
#endif
enum {
    PXL_CNT_ROW_SPAN,                   /* general point / spot row: pixels of the spans */
    PXL_CNT_ROW_LIVE,                   /* ... with albedo and visibility (arow != 0, vis != 0) */
    PXL_CNT_ROW_IN,                     /* ... and inside the radius (d2 < r4^2) */
    PXL_CNT_ROW_ATT,                    /* ... and att != 0 after falloff and cone */
    PXL_CNT_ROW_D3,                     /* ... that computed the 3D distance */
    PXL_CNT_ROW_LIT,                    /* ... that added diffuse light (w8 != 0) */
    PXL_CNT_ROW_HLEN,                   /* ... that took the specular isqrt and division */
    PXL_CNT_SOFT_OUTER,                 /* soft shadows: pixels of the outer spans */
    PXL_CNT_SOFT_UMBRA,                 /* ... set by the umbra fills */
    PXL_CNT_SOFT_PEN,                   /* ... evaluated by the penumbra rasterizer */
    PXL_CNT_SOFT_BODY,                  /* ... point_in_soft_body calls */
    PXL_CNT_SOFT_BAND_CAND,             /* ... band-level Y-overlapping candidates */
    PXL_CNT_SOFT_BAND_REJ,              /* ... rejected by band X/half-plane cull */
    PXL_CNT_SOFT_DDA_TRY,               /* ... per-row outer span tests */
    PXL_CNT_SOFT_DDA_MISS,              /* ... per-row outer span misses */
    PXL_CNT_SOFT_OPT_D_TRY,             /* ... Opt D umbra solve attempts */
    PXL_CNT_SOFT_OPT_D_HIT,             /* ... Opt D non-empty umbra hits */
    PXL_CNT_SOFT_SPANS,                 /* ... penumbra spans after zero-trim */
    PXL_CNT_SOFT_BODY_SPANS,            /* ... penumbra spans with check_body */
    PXL_CNT_SOFT_FADE_SPANS,            /* ... penumbra spans with do_fade */
    PXL_CNT_SOFT_SPAN_LT8,              /* ... fast penumbra spans shorter than 8px */
    PXL_CNT_SOFT_ONE_SIDE_PX,           /* ... pixels entering raster_soft_one_side */
    PXL_CNT_SOFT_AVX_PX,                /* ... pixels processed by AVX2 soft loops */
    PXL_CNT_N
};

/* Per-worker reusable band G-buffer (lazy allocated only when a lit Group is present). */
typedef struct PxlBandBuf {
    int width, height;                  /* allocated width and max band height (BAND or px.h for fallback) */
    int acc_stride;                     /* (width + 15) & ~15: 32-byte aligned row stride for uint16_t SoA planes */
    uint32_t *albedo;                   /* width * height premultiplied ARGB */
    uint32_t *normal;                   /* width * height packed normals + mat_id */
    uint32_t *emissive;                 /* width * height premultiplied ARGB (only when has_emissive_blend) */
    uint16_t *diff_r, *diff_g, *diff_b; /* acc_stride * height each (8.8 RGB SoA; single 32B-aligned block at diff_r) */
    uint16_t *spec_r, *spec_g, *spec_b; /* acc_stride * height each (8.8 RGB SoA; single 32B-aligned block at spec_r) */
    uint8_t *shadow;                    /* width * height (0..255 visibility) */
    int16_t *dirty_x0;                  /* height entries */
    int16_t *dirty_x1;                  /* height entries */
    PxlSpan *spans;
    int capspans;
    PxlWedgeDDA *band_wdda;             /* band-filtered hard-shadow wedge DDAs (lazy heap) */
    int cap_band_wdda;
    PxlWedgeDDA *band_swdda;            /* band-filtered soft-shadow outer/umbra wedge DDAs (lazy heap) */
    int cap_band_swdda;
    size_t cap_pix;                     /* allocated albedo/normal/shadow pixels */
    size_t cap_acc;                     /* allocated SoA plane pixels (acc_stride * height) for diff_* */
    size_t cap_emissive;
    size_t cap_spec;                    /* allocated SoA plane pixels (acc_stride * height) for spec_* */
    int cap_rows;
    uint64_t prof[PXL_PROF_N];          /* SOFIA_PIXEL_PROFILE: ticks per section (the caller sums and clears) */
    uint64_t check_fail;                /* SOFIA_PIXEL_LIGHT_CHECK: pixels a fast path would get wrong (stays 0) */
    uint64_t cnt[PXL_CNT_N];            /* PXL_COUNT: pixel counts (the caller sums and clears) */
} PxlBandBuf;

/* 2x2 inverse-transpose normal transform quantized to 8.8 signed fixed-point (256 = 1.0). */
typedef struct PxlNormMat {
    int16_t m00, m01, m10, m11, mzz;
    uint8_t uniform;                    /* 1: orthonormal (length already ~127); 0: renormalize with isqrt */
} PxlNormMat;

/* Diagnostics, set once by the host before the first frame (no drawing worker runs yet): profile
   (SOFIA_PIXEL_PROFILE): PxlBandBuf.prof is filled; check (SOFIA_PIXEL_LIGHT_CHECK): the span clips are checked
   pixel by pixel against the whole spans (PxlBandBuf.check_fail); plain (SOFIA_PIXEL_LIGHT_PLAIN): no span clips
   or specialized point / spot and penumbra loops, for comparison with the fast paths. The
   pixels are the same in every setting. */
void pxl_configure(int profile, int check, int plain);
void pxl_set_simd(int mode);            /* -1 = auto (use AVX2 if CPU supports it), 0 = scalar only, 1 = request AVX2 */
int pxl_simd_active(void);              /* 1 when AVX2 kernels are enabled, 0 when running scalar */
uint64_t pxl_tick(void);                /* a cheap ever-rising clock for the profile (CPU ticks, or ns) */

/* Lifecycle & LUT init */
void pxl_init_luts(void);
uint32_t pxl_isqrt32(uint32_t v);
uint32_t pxl_isqrt64(uint64_t v);
uint32_t pxl_pack_normal_d(double nx, double ny, double nz, uint8_t mat_id);
void pxl_norm_mat_from_2x2(double a, double b, double c, double d, PxlNormMat *out);
uint32_t pxl_xform_normal(uint32_t packed_local, const PxlNormMat *nm, uint8_t mat_id);

/* Band buffer management */
int pxl_band_ensure(PxlBandBuf *buf, int width, int height, int need_spec, int need_emissive);
void pxl_band_free(PxlBandBuf *buf);
void pxl_band_begin(PxlBandBuf *buf, int y0_buf, int r0, int r1, int x0, int x1, int need_emissive);

/* LitGroup frame pool helpers */
void pxl_litgroup_reset(PxlLitGroup *lg, uint32_t ambient, uint8_t quantize, uint8_t debug_mode);
void pxl_litgroup_free(PxlLitGroup *lg);
uint8_t pxl_litgroup_add_mat(PxlLitGroup *lg, uint8_t spec_str, uint8_t spec_tier, uint8_t emissive);
/* The next occluder slot, zeroed (commit it with lg->noccs++), or NULL at PXL_MAX_OCCS or out of memory. */
PxlOcc *pxl_litgroup_occ_slot(PxlLitGroup *lg);

/* Pre-pass (runs once per frame per lit Group before draw_band) */
void pxl_prepare_group(PxlLitGroup *lg, int screen_w, int screen_h);

/* Convex hull (Andrew's monotone chain, positive-area screen winding, <= PXL_MAX_POLY_VERTS) */
int pxl_convex_hull(const double *xy, int n, double *out_x, double *out_y);

/* Tilemap grid -> merged boundary segments (removes shared edges & merges collinear runs) */
int pxl_grid_to_segments(const uint8_t *solid, int cols, int rows, double tile_size, PxlSeg **out_segs, int *out_n);

/* Per-band lighting & shadow pass: writes shaded premultiplied ARGB into buf->albedo[r * w + x]
   for rows ylo..yhi (relative to buf y0 = ylo_buf), x in x0..x1. Pure integer/LUT function! */
void pxl_shade_band(const PxlLitGroup *lg, PxlBandBuf *buf, int y0_buf, int ylo, int yhi, int x0, int x1);

/* Analytic shape normals (local grid coordinates gi, gj in 0..gw-1, 0..gh-1) */
uint32_t pxl_sample_dome(double gi, double gj, double gw, double gh, int is_circle, double strength);
uint32_t pxl_sample_bevel_analytic(double gi, double gj, double gw, double gh, int shape_kind, double corner_r,
                                   double depth, double strength);

/* NormalMap creation / generation (straight RGBA / luminance / alpha bevel) */
PxlNormalMap *pxl_nmap_from_rgba(const uint8_t *rgba, int w, int h, int flip_y);
PxlNormalMap *pxl_nmap_from_argb(const uint32_t *argb, int w, int h, int flip_y);
PxlNormalMap *pxl_nmap_from_height(const double *hfield, int w, int h, double strength);
PxlNormalMap *pxl_nmap_from_alpha_bevel(const uint8_t *alpha_mask, int w, int h, double depth, double strength);
void pxl_nmap_free(PxlNormalMap *nm);

#endif
