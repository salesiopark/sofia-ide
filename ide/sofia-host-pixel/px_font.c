/* px_font.c: the fonts of pixel.Text (규격.md 6.5; px_font.h). The built-in fonts are tables in the program;
   a font file is read once for each path while a Text holds it (like a picture, px_dobj.c pic_get) and its
   glyphs are made by stb_truetype at each size as they are needed, kept until the font is let go */
#include "px_font.h"
#include "px_core.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#if defined(__GNUC__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wunused-parameter"
#pragma GCC diagnostic ignored "-Wsign-compare"
#pragma GCC diagnostic ignored "-Wimplicit-fallthrough"
#pragma GCC diagnostic ignored "-Wmissing-field-initializers"
#endif
#define STBTT_STATIC
#define STB_TRUETYPE_IMPLEMENTATION
#include "stb_truetype.h"
#if defined(__GNUC__)
#pragma GCC diagnostic pop
#endif

enum { F_BASIC, F_BITMAP, F_FILE };

/* a glyph of a font file at a size, kept */
typedef struct Kept {
    uint32_t cp;
    int size;                           /* 0: an empty place in the table */
    PxGlyph g;
    unsigned char *mem;
} Kept;

struct PxFont {
    int kind;
    const char *name;                   /* a built-in's; a file's is its path */
    const PxBitmapData *bm;             /* F_BITMAP */
    /* F_FILE */
    char *path;
    int refs;
    struct PxFont *prev, *next;
    unsigned char *data;
    stbtt_fontinfo info;
    int ascent, descent;                /* hhea, in the font's units (descent below the baseline: < 0) */
    Kept *kept;                         /* open addressing by (size, cp) */
    size_t cap, used, bytes;
};

static PxFont BASIC = {.kind = F_BASIC, .name = "basic"};
static PxFont GALMURI = {.kind = F_BITMAP, .name = "galmuri", .bm = &px_galmuri};
const char *const px_font_builtins = "'basic', 'galmuri'";

static PxFont *files;                   /* the font files in use */

#define KEPT_LIMIT ((size_t)64 << 20)   /* the glyphs a font file keeps: more, and it lets them all go first */
#define GLYPH_LIMIT ((int64_t)4 << 20)  /* a glyph larger than this many points is drawn empty */

PxFont *px_font_builtin(const char *name) {
    if (strcmp(name, "basic") == 0)
        return &BASIC;
    if (strcmp(name, "galmuri") == 0)
        return &GALMURI;
    return NULL;
}

const char *px_font_name(const PxFont *f) { return f->kind == F_FILE ? f->path : f->name; }

int px_font_unit(const PxFont *f) {
    return f->kind == F_BASIC ? PX_FONT_H : f->kind == F_BITMAP ? f->bm->size : 0;
}

int px_font_default(const PxFont *f) { return f->kind == F_FILE ? PX_FONT_FILE_DEFAULT : px_font_unit(f); }

void px_font_hold(PxFont *f) {
    if (f != NULL && f->kind == F_FILE)
        f->refs++;
}

static void forget(PxFont *f) {
    /* lets go of the glyphs it keeps */
    size_t i;
    for (i = 0; i < f->cap; i++)
        free(f->kept[i].mem);
    free(f->kept);
    f->kept = NULL;
    f->cap = f->used = f->bytes = 0;
}

void px_font_drop(PxFont *f) {
    if (f == NULL || f->kind != F_FILE || --f->refs > 0)
        return;
    if (f->prev != NULL)
        f->prev->next = f->next;
    else
        files = f->next;
    if (f->next != NULL)
        f->next->prev = f->prev;
    forget(f);
    free(f->data);
    free(f->path);
    free(f);
}

PxFont *px_font_loaded(const char *path) {
    PxFont *f;
    for (f = files; f != NULL; f = f->next)
        if (strcmp(f->path, path) == 0) {
            f->refs++;
            return f;
        }
    return NULL;
}

/* ---------------------------------------------------------------- reading a file */

static uint32_t be16(const unsigned char *p) { return (uint32_t)p[0] << 8 | p[1]; }
static uint32_t be32(const unsigned char *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }

static const char *check(const unsigned char *b, size_t n, uint32_t *start, uint32_t *glyf_len) {
    /* what stb_truetype reads without checking it, as far as it can be checked cheaply: the font's place (the
       first font of a collection), its table directory, and its glyphs' places (loca) and widths (hmtx). NULL:
       it may be given to stbtt_InitFont */
    uint32_t off = 0, k, ntables, hmtx_len = 0, hhea = 0, hhea_len = 0, maxp = 0;
    const char *bad = "it is not a TrueType or OpenType font";
    if (n < 12)
        return bad;
    if (memcmp(b, "ttcf", 4) == 0) {
        if (n < 16)
            return bad;
        off = be32(b + 12);
        if (off > n - 12)
            return bad;
    }
    k = be32(b + off);
    if (k != 0x00010000u && memcmp(b + off, "true", 4) != 0 && memcmp(b + off, "OTTO", 4) != 0)
        return bad;
    ntables = be16(b + off + 4);
    if ((uint64_t)off + 12 + (uint64_t)ntables * 16 > n)
        return "it is broken (its table directory goes past its end)";
    for (k = 0; k < ntables; k++) {
        const unsigned char *t = b + off + 12 + (size_t)k * 16;
        uint32_t at = be32(t + 8), len = be32(t + 12);
        if ((uint64_t)at + len > n)
            return "it is broken (a table goes past its end)";
        if (memcmp(t, "glyf", 4) == 0)
            *glyf_len = len;
        else if (memcmp(t, "hmtx", 4) == 0)
            hmtx_len = len;
        else if (memcmp(t, "hhea", 4) == 0) {
            hhea = at;
            hhea_len = len;
        } else if (memcmp(t, "maxp", 4) == 0)
            maxp = at;
    }
    if (hhea != 0 && hhea_len >= 36 && maxp != 0 && (uint64_t)maxp + 6 <= n) {
        uint32_t glyphs = be16(b + maxp + 4), longs = be16(b + hhea + 34);
        if (longs == 0 || (longs > glyphs ? (uint64_t)longs * 4 : (uint64_t)longs * 4 + (uint64_t)(glyphs - longs) * 2) > hmtx_len)
            return "it is broken (its glyph widths are missing)";
    }
    *start = off;
    return NULL;
}

static const char *check_loca(const stbtt_fontinfo *in, size_t n, uint32_t glyf_len) {
    /* every glyph of a TrueType font inside its glyf table */
    int g;
    uint32_t prev = 0;
    if (in->glyf == 0)
        return NULL;                            /* (CFF: stb_truetype reads it through checked buffers) */
    if (in->loca == 0 || in->numGlyphs <= 0)
        return "it is broken (it has no glyph places)";
    if ((uint64_t)in->loca + (uint64_t)(in->numGlyphs + 1) * (in->indexToLocFormat == 0 ? 2 : 4) > n)
        return "it is broken (its glyph places go past its end)";
    for (g = 0; g <= in->numGlyphs; g++) {
        const unsigned char *p = in->data + in->loca;
        uint32_t at = in->indexToLocFormat == 0 ? be16(p + g * 2) * 2 : be32(p + g * 4);
        if (at < prev || at > glyf_len)
            return "it is broken (a glyph is outside its glyph table)";
        prev = at;
    }
    return NULL;
}

PxFont *px_font_load(const char *path, unsigned char *bytes, size_t n, const char **why) {
    PxFont *f;
    uint32_t start = 0, glyf_len = 0;
    int asc, desc, gap;
    *why = n > 0x7FFFFFFF ? "it is too large" : check(bytes, n, &start, &glyf_len);
    if (*why != NULL) {
        free(bytes);
        return NULL;
    }
    f = (PxFont *)calloc(1, sizeof(PxFont));
    if (f == NULL || (f->path = (char *)malloc(strlen(path) + 1)) == NULL) {
        free(f);
        free(bytes);
        *why = "not enough memory";
        return NULL;
    }
    memcpy(f->path, path, strlen(path) + 1);
    f->kind = F_FILE;
    f->data = bytes;
    if (!stbtt_InitFont(&f->info, bytes, (int)start)) {
        *why = "it is not a TrueType or OpenType font (a table it needs is missing)";
    } else {
        *why = check_loca(&f->info, n, glyf_len);
    }
    if (*why != NULL) {
        free(f->path);
        free(f);
        free(bytes);
        return NULL;
    }
    stbtt_GetFontVMetrics(&f->info, &asc, &desc, &gap);
    f->ascent = asc;
    f->descent = desc;
    f->refs = 1;
    f->next = files;
    if (files != NULL)
        files->prev = f;
    files = f;
    return f;
}

/* ---------------------------------------------------------------- lines and glyphs */

static void file_line(const PxFont *f, int size, float *scale, int *base, int *line) {
    /* at size (the em in points): the scale of the font's units, the baseline and the line in points (hhea's
       ascender and descender; its line gap is left to Text.setLineSpacing) */
    float s = stbtt_ScaleForMappingEmToPixels(&f->info, (float)size);
    *scale = s;
    *base = (int)floor(f->ascent * s + 0.5);
    *line = *base + (int)floor(-f->descent * s + 0.5);
    if (*line < 1)
        *line = 1;
}

int px_font_line(PxFont *f, int size, int *scale) {
    switch (f->kind) {
    case F_BASIC:
        *scale = size / PX_FONT_H;
        return PX_FONT_H * *scale;
    case F_BITMAP:
        *scale = size / f->bm->size;
        return f->bm->line * *scale;
    default: {
        float s;
        int base, line;
        file_line(f, size, &s, &base, &line);
        *scale = 1;
        return line;
    }
    }
}

static unsigned char one[1024];         /* a built-in glyph's points (the VM's thread only) */

static void basic_glyph(uint32_t cp, PxGlyph *g) {
    const char *rows = px_glyph(cp);
    int r, k;
    for (r = 0; r < 5; r++)
        for (k = 0; k < 3; k++)
            one[r * 3 + k] = ((rows[r] - '0') & (4 >> k)) != 0;
    g->w = 3;
    g->h = 5;
    g->x = g->y = 0;
    g->adv = PX_FONT_W;
    g->bits = one;
}

static void bitmap_glyph(const PxBitmapData *bm, uint32_t cp, PxGlyph *g) {
    int lo = 0, hi = bm->nranges - 1, idx = bm->missing, j;
    uint32_t bit, i, n;
    const int8_t *m;
    while (lo <= hi) {                          /* the run of cp */
        int mid = (lo + hi) / 2;
        if (cp < bm->ranges[mid][0])
            hi = mid - 1;
        else if (cp >= bm->ranges[mid][0] + bm->ranges[mid][1])
            lo = mid + 1;
        else {
            idx = (int)(bm->ranges[mid][2] + (cp - bm->ranges[mid][0]));
            break;
        }
    }
    bit = bm->starts[idx / bm->step];
    for (j = idx - idx % bm->step; j < idx; j++) {
        m = bm->metrics[bm->cls[j]];
        bit += (uint32_t)(m[0] * m[1]);
    }
    m = bm->metrics[bm->cls[idx]];
    n = (uint32_t)(m[0] * m[1]);
    if (n > sizeof one)
        n = 0;                                  /* (the generator keeps them small: not reached) */
    for (i = 0; i < n; i++, bit++)
        one[i] = (unsigned char)(bm->bits[bit >> 5] >> (31 - (bit & 31)) & 1);
    g->w = n > 0 ? m[0] : 0;
    g->h = n > 0 ? m[1] : 0;
    g->x = m[2];
    g->y = m[3];
    g->adv = m[4];
    g->bits = one;
}

static size_t slot(const Kept *t, size_t cap, int size, uint32_t cp) {
    size_t i = ((size_t)cp * 2654435761u ^ (size_t)size * 40503u) & (cap - 1);
    while (t[i].size != 0 && (t[i].size != size || t[i].cp != cp))
        i = (i + 1) & (cap - 1);
    return i;
}

static int grow(PxFont *f) {
    size_t cap = f->cap ? f->cap * 2 : 256, i;
    Kept *t = (Kept *)calloc(cap, sizeof(Kept));
    if (t == NULL)
        return 0;
    for (i = 0; i < f->cap; i++)
        if (f->kept[i].size != 0)
            t[slot(t, cap, f->kept[i].size, f->kept[i].cp)] = f->kept[i];
    free(f->kept);
    f->kept = t;
    f->cap = cap;
    return 1;
}

static int file_glyph(PxFont *f, int size, uint32_t cp, PxGlyph *g) {
    float s;
    int base, line, idx, aw, lsb, x0, y0, x1, y1, w, h;
    size_t i, k;
    unsigned char *mem = NULL;
    Kept *e;
    if (f->cap > 0) {
        e = &f->kept[slot(f->kept, f->cap, size, cp)];
        if (e->size != 0) {
            *g = e->g;
            return 1;
        }
    }
    file_line(f, size, &s, &base, &line);
    idx = stbtt_FindGlyphIndex(&f->info, (int)cp);     /* (0: the font's own glyph for one it does not have) */
    if (idx < 0 || idx >= f->info.numGlyphs)
        idx = 0;                                /* (a broken cmap: its widths and places end at numGlyphs) */
    stbtt_GetGlyphHMetrics(&f->info, idx, &aw, &lsb);
    stbtt_GetGlyphBitmapBox(&f->info, idx, s, s, &x0, &y0, &x1, &y1);
    w = x1 - x0;
    h = y1 - y0;
    if (w <= 0 || h <= 0 || (int64_t)w * h > GLYPH_LIMIT)
        w = h = 0;
    if (w > 0) {
        mem = (unsigned char *)calloc((size_t)w * (size_t)h, 1);
        if (mem == NULL)
            return 0;
        stbtt_MakeGlyphBitmap(&f->info, mem, w, h, w, s, s, idx);
        for (k = 0; k < (size_t)w * (size_t)h; k++)
            mem[k] = mem[k] >= 128;             /* points, not shades: a point half covered or more is drawn, as
                                                   a block's center decides elsewhere (규격 3장). A pixel font at a
                                                   multiple of its size covers whole points; a font not made of
                                                   points loses thin strokes when small */
    }
    if (f->bytes + (size_t)w * (size_t)h > KEPT_LIMIT)
        forget(f);
    if ((f->used + 1) * 2 > f->cap && !grow(f)) {
        free(mem);
        return 0;
    }
    i = slot(f->kept, f->cap, size, cp);
    e = &f->kept[i];
    e->cp = cp;
    e->size = size;
    e->mem = mem;
    e->g.w = w;
    e->g.h = h;
    e->g.x = x0;
    e->g.y = base + y0;
    e->g.adv = (int)floor(aw * s + 0.5);
    e->g.bits = mem;
    f->used++;
    f->bytes += (size_t)w * (size_t)h;
    *g = e->g;
    return 1;
}

int px_font_glyph(PxFont *f, int size, uint32_t cp, PxGlyph *g) {
    switch (f->kind) {
    case F_BASIC: basic_glyph(cp, g); return 1;
    case F_BITMAP: bitmap_glyph(f->bm, cp, g); return 1;
    default: return file_glyph(f, size, cp, g);
    }
}
