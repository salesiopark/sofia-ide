/* px_font.h: the fonts of pixel.Text (규격.md 6.5): the built-in 'basic' (px_core.c's 3 x 5 points, ASCII) and
   'galmuri' (Galmuri11, px_galmuri.c), and TrueType or OpenType files read through stb_truetype. Only the VM's
   thread uses them (Text makes its points when it changes; drawing reads only those) */
#ifndef PXFONT_H_INCLUDED
#define PXFONT_H_INCLUDED

#include <stddef.h>
#include <stdint.h>

typedef struct PxFont PxFont;

/* a glyph: w x h points, one byte each (1 drawn), row by row; its top left x points right of the pen and y down
   from the top of the line; the pen then moves adv. A built-in font gives it at its own size, to be drawn
   `scale` times as large (px_font_line); a file at the size asked for (scale 1) */
typedef struct PxGlyph {
    int w, h, x, y, adv;
    const unsigned char *bits;
} PxGlyph;

/* a built-in bitmap font (px_galmuri.c, made by fonts/make_galmuri.py) */
typedef struct PxBitmapData {
    int size, ascent, line;             /* its own size; the baseline and the line, in its points */
    int maxw, maxh;                     /* its largest glyph */
    int nranges;
    const uint32_t (*ranges)[3];        /* runs of code points: the first, how many, the glyph of the first */
    const uint16_t *cls;                /* each glyph's metrics: */
    const int8_t (*metrics)[5];         /* w, h, x, y, adv */
    const uint32_t *starts;             /* the bit where glyph 0, step, 2 step ... starts */
    int step;
    const uint32_t *bits;               /* the glyphs' points one after another, w x h bits row by row, from the
                                           top bit of each word */
    int missing;                        /* the glyph of a code point it does not have */
} PxBitmapData;

extern const PxBitmapData px_galmuri;

#define PX_FONT_FILE_DEFAULT 16         /* the size of a font file when none is given */
#define PX_FONT_MAX_SIZE 1000

PxFont *px_font_builtin(const char *name);              /* 'basic', 'galmuri'; NULL none */
extern const char *const px_font_builtins;              /* their names, for messages */
PxFont *px_font_loaded(const char *path);               /* a file read already (one reference more), or NULL */
/* a font from a file's bytes (malloc'd; the font keeps them, also when it fails: it frees them): NULL and why,
   or the font with one reference */
PxFont *px_font_load(const char *path, unsigned char *bytes, size_t n, const char **why);
void px_font_hold(PxFont *f);           /* (built-in fonts are never freed: these do nothing for them) */
void px_font_drop(PxFont *f);
const char *px_font_name(const PxFont *f);              /* its name, or the path of its file */
int px_font_unit(const PxFont *f);      /* a built-in: its own size (its sizes are multiples of it); a file: 0 */
int px_font_default(const PxFont *f);   /* the size it gets when none is given */
int px_font_line(PxFont *f, int size, int *scale);      /* the height of a line at size, in points */
int px_font_glyph(PxFont *f, int size, uint32_t cp, PxGlyph *g);       /* 0: not enough memory */

#endif
