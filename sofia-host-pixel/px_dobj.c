/* The display objects of module pixel (규격.md 3장, 4장): Image, ImageRegion, Sprite, DotMap, the shapes (Shape
   and its kinds: Circle, Rect, Polygon, Star, Heart, RoundRect, Arrow), Text, Group; and ImageSheet, the frames
   a Sprite shows (no display object).

   Every object made is on the screen until remove(): in a list, its scene's (in the order they were made)
   or a group's (in the order they were added); the scenes' lists are drawn in the order the scenes were
   made, those that are shown (pixel.goto, 규격.md 7.3). A frame draws the lists in order, a group's children where
   the group is, each through its transform: the parents' and its own x, y, rot (degrees, clockwise),
   scaleX, scaleY about its center, its alpha times the parents'. Each object point shows as an upright
   block of screen points (draw_one: dots stay rectangles when turned); a block takes the color of the
   object point under its center (no blending of points); alpha mixes it with what is below.

   An object on the screen is kept by a reference (sf_ref), so it lives without a variable; remove() lets it
   go. During the update phase a removed object's reference is let go only after the phase, so the list of
   objects the phase walks stays good. The C data of an object is a Dobj (zero-filled until its init runs);
   points and text are memory of its own (malloc), freed with the object.

   pixel.Timer (규격.md 7.1) is here too: a timer can belong to an object (addTimer, removeAfter) and ends
   when the object is removed, so the two share the removing and the phases' deferred references. So does
   shift() (규격.md 5.2): steps to target values, made in the movement step, their onEnd called in the
   timers' phase. */
#include <errno.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "px_body.h"
#include "px_core.h"
#include "px_font.h"
#include "px_light.h"
#include "px_png.h"
#include "px_shape.h"
#include "px_window.h"

enum { K_IMAGE, K_DOTMAP, K_CIRCLE, K_RECT, K_TEXT, K_GROUP, K_SHAPE, K_SPRITE, NKINDS, K_LIGHT = NKINDS, K_OCCLUDER };
static const char *const KIND[] = {"Image", "DotMap", "Circle", "Rect", "Text", "Group", "Shape", "Sprite"};
static const char *const LIGHTNAME[3] = {"PointLight", "SpotLight", "DirLight"};
static const char *const DBGNAME[5] = {"none", "albedo", "normal", "lightmap", "shadow"};
_Static_assert(NKINDS == PX_NKINDS, "px_core.h counts the kinds (the status layer)");
/* the shapes made of corner points (K_SHAPE, 규격.md 6.7): a Shape of the program's points, or one pixel makes */
enum { S_SHAPE, S_POLYGON, S_STAR, S_HEART, S_ROUNDRECT, S_ARROW };
static const char *const SHAPENAME[] = {"Shape", "Polygon", "Star", "Heart", "RoundRect", "Arrow"};

#define MAGIC 0x50584f42u               /* a Dobj whose init ran */
#define MAXSIDE 1024                    /* a DotMap: 1..1024 points a side (a picture: PX_PNG_MAX) */
#define NOTINT 0x01000000u              /* no flash tint (24-bit RGB uses only bits 0..23) */
#define PX_GRAD_MAX 8                   /* maximum color stops in a linear or radial gradient */
#define PX_ISO_MAX 4                    /* maximum nested isolated blend groups per band */

enum { BLEND_NORMAL = 0, BLEND_ADD = 1, BLEND_MULTIPLY = 2, BLEND_SCREEN = 3 };
static const char *const BLENDNAME[4] = {"normal", "add", "multiply", "screen"};
enum { GRAD_LINEAR = 1, GRAD_RADIAL = 2 };
enum { OP_DRAW = 0, OP_LAYER_BEGIN = 1, OP_LAYER_END = 2, OP_LIT_BEGIN = 3, OP_LIT_END = 4 };

typedef struct PxColor {
    uint32_t argb;                      /* internal 0xAARRGGBB (A 0..255) */
    uint8_t set;                        /* 0: nil (no color), 1: color set */
} PxColor;

typedef struct PxGrad {
    uint8_t mode;                       /* GRAD_LINEAR or GRAD_RADIAL */
    uint8_t nstops;                     /* 2 .. PX_GRAD_MAX */
    uint8_t has_r;                      /* GRAD_RADIAL: 0 auto default, 1 explicit r */
    uint8_t default_pos;                /* 1: 2 stops at exact 0.0 and 1.0 (compact getGradient) */
    uint32_t col[PX_GRAD_MAX];          /* internal 0xAARRGGBB */
    double pos[PX_GRAD_MAX];            /* non-decreasing in [0.0, 1.0] */
    double angle, gx, gy;               /* GRAD_LINEAR: normalized degrees [0, 360), unit (cos, sin) */
    double cx, cy, r;                   /* GRAD_RADIAL: offset from grid center, radius in points */
} PxGrad;

typedef struct PxGradEval {
    double a, b, c;                     /* LINEAR: a=tmin, b=tinv, c=0; RADIAL: a=cx_grid, b=cy_grid, c=1/r */
} PxGradEval;

typedef struct Surf {
    uint32_t *base;                     /* screen (0x00RRGGBB, y0=0, layer=0) or band layer (premul ARGB) */
    int64_t y0;
    int layer;
    PxlBandBuf *litbuf;                 /* non-NULL when drawing into a lit Group's per-band G-buffer */
    const PxlLitGroup *lit_lg;          /* enclosing lit Group state */
    int lit_active;                     /* 1: write normal + mat_id alongside albedo */
} Surf;
#define ROWP(S, Y) ((S)->base + (size_t)((Y) - (S)->y0) * (size_t)px.w)

static void grad_clear(PxGrad **gp) {
    free(*gp);
    *gp = NULL;
}

static const PxColor NO_COLOR = {0, 0};

static inline uint32_t rgba_to_argb(uint32_t rgba) {
    return ((rgba & 0xFFu) << 24) | (rgba >> 8);
}

static inline uint32_t argb_to_rgba(uint32_t argb) {
    return (argb << 8) | (argb >> 24);
}

uint32_t px_argb_to_rgba(uint32_t argb) {
    return argb_to_rgba(argb);
}

uint32_t px_mix_argb(uint32_t c0, uint32_t c1, double t) {
    double s;
    uint32_t a, r, g, b;
    if (t <= 0.0)
        return c0;
    if (t >= 1.0)
        return c1;
    s = 1.0 - t;
    a = (uint32_t)(((c0 >> 24) & 0xFFu) * s + ((c1 >> 24) & 0xFFu) * t + 0.5);
    r = (uint32_t)(((c0 >> 16) & 0xFFu) * s + ((c1 >> 16) & 0xFFu) * t + 0.5);
    g = (uint32_t)(((c0 >> 8) & 0xFFu) * s + ((c1 >> 8) & 0xFFu) * t + 0.5);
    b = (uint32_t)((c0 & 0xFFu) * s + (c1 & 0xFFu) * t + 0.5);
    return (a << 24) | (r << 16) | (g << 8) | b;
}

uint32_t px_mul_argb(uint32_t p, uint32_t mul) {
    uint32_t a, r, g, b;
    if (mul == 0xFFFFFFFFu)
        return p;
    a = (((p >> 24) & 0xFFu) * ((mul >> 24) & 0xFFu) + 127u) / 255u;
    if (a == 0)
        return 0;
    r = (((p >> 16) & 0xFFu) * ((mul >> 16) & 0xFFu) + 127u) / 255u;
    g = (((p >> 8) & 0xFFu) * ((mul >> 8) & 0xFFu) + 127u) / 255u;
    b = ((p & 0xFFu) * (mul & 0xFFu) + 127u) / 255u;
    return (a << 24) | (r << 16) | (g << 8) | b;
}

typedef struct Dobj Dobj;
typedef struct Shift Shift;
typedef struct Wave Wave;
typedef struct Pulse Pulse;
typedef struct Anim Anim;
typedef struct Body Body;
typedef struct PxLitExt PxLitExt;

/* the corners of a hit polygon (setHitPolygon, 규격.md 5.5): a convex polygon of 3 to 8 corners (the most Box2D's
   polygon takes), in the object's own coordinates from the center of its point grid, as given (either way round) */
#define HITPOLY_MAX 8
typedef struct HitPoly {
    int n;
    double x[HITPOLY_MAX], y[HITPOLY_MAX];
} HitPoly;

struct PxLitExt {
    /* Group lighting (K_GROUP) */
    uint8_t lit_enabled;
    uint8_t quantize;                   /* 0 off, else 2..32 */
    uint8_t debug_mode;                 /* PXL_DBG_NONE .. PXL_DBG_SHADOW */
    uint32_t ambient;                   /* 0x00RRGGBB */

    /* Normal & material (sized Display) */
    uint8_t norm_mode;                  /* PXL_NORM_NONE .. PXL_NORM_BEVEL */
    uint8_t nmap_from_sheet;            /* nmap came from the ImageSheet of Image(sheet, n) / Sprite(sheet) */
    PxlNormalMap *nmap;                 /* retained ref (PXL_NORM_MAP) */
    int nmap_ref;                       /* Sofia ref for getNormalMap() */
    PxlNormalMap *bevel_cache;          /* lazy cached bevel for arbitrary shapes / dotmaps */
    unsigned bevel_gen;
    int bevel_frame;                    /* Sprite frame when bevel_cache was built */
    double norm_strength;               /* dome / bevel strength */
    double bevel_depth;                 /* bevel depth in points */
    uint8_t spec_str;                   /* 0..255 (128 = 1.0) */
    uint8_t spec_tier;                  /* 0..5 -> 4, 8, 16, 32, 64, 128 */
    uint8_t emissive;                   /* 0..255 (0.0..1.0) */

    /* Occluder (sized Display OR K_OCCLUDER) */
    uint8_t occ_enabled;
    uint8_t occ_self_shadow;
    uint8_t occ_opacity;                /* 0..255 */
    uint8_t occ_shape;                  /* PXL_OCC_BOX .. PXL_OCC_SEGMENTS */
    uint8_t occ_one_sided;              /* PXL_OCC_SEGMENTS of px.occludersFromGrid: segments face out of the tiles */
    double occ_height;                  /* default 40.0 */
    uint32_t occ_mask;                  /* default 0xFFFFFFFF */
    double occ_w, occ_h, occ_r;
    double *occ_pts;                    /* K_OCCLUDER polygon or segment endpoints (x,y pairs) */
    int occ_npts;                       /* number of (x,y) points (segments: 2*nsegs) */

    /* Light (K_LIGHT) */
    uint8_t light_kind;                 /* PXL_LIGHT_POINT, _SPOT, _DIR */
    uint8_t cast_shadow;                /* default 0 */
    uint8_t falloff;                    /* 1 linear, 2 quad (default), 3 cubic */
    uint32_t light_color;               /* 0x00RRGGBB */
    double intensity;                   /* default 1.0 */
    double radius;
    double height;                      /* light elevation above z=0 */
    double inner_cone;                  /* SpotLight full inner cone degrees */
    double outer_cone;                  /* SpotLight full outer cone degrees */
    double elevation;                   /* DirLight altitude degrees */
    double softness;                    /* px (point/spot) or deg (dir) */
    uint32_t light_mask;                /* default 0xFFFFFFFF */
};

typedef struct List {
    Dobj **items;
    int n, cap;
} List;

/* A picture read from a PNG file (규격.md 6.1): read once for each path while something holds it. Image,
   ImageRegion, ImageSheet and Sprite each hold one reference; the last one frees it. The pictures in use are
   a list of their own links (pics), which holds no reference: a path opened again while its picture is held
   gets that picture, else the file is read again */
typedef struct Pic {
    int w, h;
    uint32_t *pix;                      /* ARGB, A 0..255 */
    int refs;
    char *path;                         /* (a copy: sf_path gives the argument's own bytes) */
    struct Pic *prev, *next;
} Pic;

/* Sprite.play (규격.md 6.10): counted in the movement step, like a shift */
struct Anim {
    int *frames;                        /* the sheet's frame numbers to show; NULL: 0, 1 ... n - 1 */
    size_t n;
    double secs, loops;                 /* a round's time; rounds to make (an integer, or inf) */
    double t;                           /* movement steps counted (not while paused, nor in a hidden scene) */
    int endref;                         /* onEnd's reference; 0 none */
    int ready, paused, done;
};

struct Dobj {
    uint32_t magic;
    int kind;
    int ref;                            /* > 0 on the screen; 0 not made yet; -1 removed */
    double x, y, rot, alpha, sx, sy;
    double ax, ay;                      /* the anchor (규격.md 5장): of its size, 0.5 the center; not a Group's */
    int hidden;                         /* hide(): drawn with alpha 0; alpha itself is kept for show() */
    /* the changes a second (규격.md 5.1): x, y, rot, alpha, scaleX, scaleY; moving: a bit for each that is not
       0 (most objects do not move: one test a frame) */
    double dx, dy, drot, dalpha, dsx, dsy;
    unsigned moving;
    Dobj *parent;                       /* NULL: its scene's list */
    struct Stage *stage;                /* (parent NULL) the scene it is in */
    /* DotMap (A 0..255), Text (A 0 or 255, made from the text): points of its own. Image, ImageRegion and
       Sprite show the part w x h at (rx, ry) of a picture they share (pic; NULL once removed) */
    int w, h;
    uint32_t *pix;
    Pic *pic;
    int rx, ry;
    int fcount, fcols, frame;           /* Sprite: its sheet's frames (w x h each) and columns; the one shown */
    Anim *anim;                         /* Sprite: play() (NULL none) */
    unsigned animgen;                   /* one more each time its play is dropped */
    /* the shapes: Circle (r), Rect (rw, rh), and those made of corner points (K_SHAPE) */
    int r, rw, rh, lw;
    PxColor fill, line;
    PxColor mul_tint;                   /* Display.setTint (multiply, inherited through Group) */
    PxGrad *grad;                       /* Shape / Text fill gradient (NULL none) */
    PxGrad *tint_grad;                  /* sized Display multiply gradient tint (NULL none) */
    uint8_t blend;                      /* BLEND_NORMAL, _ADD, _MULTIPLY, _SCREEN */
    int sub;                            /* K_SHAPE: which (S_SHAPE ...); K_IMAGE: 1 an ImageRegion */
    double *pts;                        /* S_SHAPE: its corner points as given, x y pairs */
    int npts;
    int sides;                          /* Polygon: corners; Star: spikes */
    double ratio;                       /* Star: inner radius / radius */
    union {
        struct {
            double corner, head, tailw, tailh;  /* RoundRect (rw, rh, corner), Arrow (rw, head, tailw, tailh); < 0:
                                                   the default, which follows the size */
        };
        struct {                        /* Text (6.5): its font (NULL 'basic'; a file's holds a reference), its size
                                           (0: the font's own), the points more between its lines */
            PxFont *font;
            int fsize, lspace;
        };
    };
    unsigned char *cells;               /* K_SHAPE: its point grid (px_shape.c): 0 none, 1 fill, 2 line */
    int gw, gh;
    double ou, ov;                      /* the grid's top left corner, from the object's center */
    /* Text */
    char *text;
    size_t textlen;
    int wrap;                           /* 0: no wrapping, else the width in points */
    uint32_t color;
    List kids;                          /* Group: its children, in drawing order */
    int ntimers;                        /* its timers that have not ended (addTimer, removeAfter) */
    Shift *shift;                       /* shift() (규격.md 5.2): NULL none */
    unsigned shiftgen;                  /* one more each time its shift is dropped */
    /* the effects (규격.md 5.4): drawn over the values, never put into them. NULL none */
    Wave *wave;
    unsigned wavegen;                   /* one more each time its wave is dropped */
    Pulse *flash, *blink;
    uint64_t serial;                    /* one for each object made in the run, in that order */
    /* the hit shape (규격.md 5.5): HIT_OWN its own, HIT_BOX hw x hh, HIT_CIRCLE hr; moved (hdx, hdy); HIT_POLY the
       polygon hpoly (NULL until the first setHitPolygon, then kept: the mode says whether it counts). A Group has
       none (hitmode stays HIT_OWN): its place holds the Group's clip (6.6, has_clip), cw x ch moved (cdx, cdy) */
    int hitmode;
    HitPoly *hpoly;
    unsigned shape_gen;                 /* bumped on size, grid, or hit-shape changes (body_sync) */
    union {
        struct {
            double hw, hh, hr, hdx, hdy;
        };
        struct {
            double cw, ch, cdx, cdy;
        };
    };
    int tag;                            /* setTag: 0 none, else the name's number + 1 */
    /* its class has a Sofia update(dt), onTap(e), onTouch(e) method (규격.md 5장, 4.2; fixed at start()); a
       Group's setClip; removeWhenOut (in watches). Bits: the object stays the size it was (the VM's memory,
       which the status layer shows) */
    unsigned char has_update : 1, has_tap : 1, has_touch : 1, has_clip : 1, out_watch : 1;
    Body *body;                         /* setBody: NULL none */
    PxLitExt *lit;                      /* Stage 3 lighting/normal/occluder/light side data (NULL unused) */
};

/* A scene (규격.md 7.3): its objects that are in no group. The first is the top level's; pixel.goto makes the
   others, one for each scene class */
typedef struct Stage {
    List kids;
    double x, rot, alpha;               /* where a transition has it: 0, 0, 1 when none runs */
    int shown;                          /* drawn; its objects move and update, their timers count */
    int sref, cref;                     /* the scene object and its class (0, 0: the first) */
} Stage;

/* a body (5.5; the part of the file that makes them is at its end) */
typedef struct World World;
struct Body {
    Dobj *d;
    int ref;                            /* d's reference (the events phase may give a removed object) */
    PxbBody *b;                         /* NULL: in no world (no world could be made) */
    World *w;
    int kind;                           /* PXB_STATIC ... */
    int alive;
    uint64_t id;                        /* one for each body made in the run (the pairs' key) */
    double bounce, friction, damping, gscale;
    int rotate, sensor, oneway;
    uint64_t ignore;                    /* the bits of the tags it ignores */
    int hitref, leaveref;
    int listens;                        /* it has onHit or onLeave: Box2D reports its touching (a pair of two
                                           that do not is not followed) */
    unsigned place;                     /* one more each time it leaves its world (body_unplace) */
    double lx, ly, lrot;                /* what the body was given or gave last */
    double ldx, ldy, ldrot;
    double lsx, lsy, lax, lay;          /* scale, anchor and shape_gen when lshape was built */
    unsigned lshape_gen;
    PxbShape lshape;
    int off;                            /* left out: a value of it that is not finite, or too far */
    int awake0;                         /* (dynamic) awake before or after one of this frame's steps */
    double c0, s0;                      /* its turn after the last step */
    double turned;                      /* radians it turned in this frame's steps */
    Body *next_dead;
};

static const char *name_of(const Dobj *d) {
    /* the kind as messages name it ('Heart.setRadius'); a Display whose init did not run */
    if (d->magic != MAGIC)
        return "Display";
    if (d->kind == K_LIGHT)
        return LIGHTNAME[d->sub >= 0 && d->sub < 3 ? d->sub : 0];
    if (d->kind == K_OCCLUDER)
        return "Occluder";
    return d->kind == K_SHAPE ? SHAPENAME[d->sub] : d->kind == K_IMAGE && d->sub ? "ImageRegion" : KIND[d->kind];
}

static Stage first = {{NULL, 0, 0}, 0, 0, 1, 1, 0, 0};
static Stage **stages;                  /* the scenes pixel.goto made, in that order (after first) */
static int nstages, capstages;
static Stage *active = &first;          /* the scene shown, or coming in */
static Stage *cur = &first;             /* where a new object goes: active, or the scene (or layer) whose
                                           code runs */
/* the two layers (규격.md 5.3): kept like scenes that are always shown and never move; bg is drawn under the
   scenes, ui over them. Not scenes: pixel.goto never looks at them */
static Stage bglayer = {{NULL, 0, 0}, 0, 0, 1, 1, 0, 0};
static Stage uilayer = {{NULL, 0, 0}, 0, 0, 1, 1, 0, 0};

static Stage *stage_at(int k) {
    return k == 0 ? &first : stages[k - 1];
}

/* every list of roots in drawing order: bg, the scenes (k 1 .. nstages + 1), ui */
static int nroots(void) {
    return nstages + 3;
}
static Stage *root_at(int k) {
    return k == 0 ? &bglayer : k == nstages + 2 ? &uilayer : stage_at(k - 1);
}
static int is_layer(const Stage *s) {
    return s == &bglayer || s == &uilayer;
}

static Stage *scene_of(const Dobj *d) {
    while (d->parent != NULL)
        d = d->parent;
    return d->stage;
}
static int in_phase;                    /* during px_update, px_timers: references let go after it */
static int *later;                      /* those references */
static int nlater, caplater;
static int nheld;                       /* references the host holds (objects, timers), those in later too:
                                           later has room for all of them, so let_go never needs memory */
static sf_State *state;                 /* for remove() outside a host call (the update phase) */
typedef struct Scratch {                /* a drawing worker's rows: each column's block and precomputed */
    double *colblock, *colu, *colv;     /* inverse-x terms, plus a block row's colors (px_compose) */
    uint32_t *rowcolor;
    uint32_t *rownorm;                  /* block row's world-space packed normals (inside lit groups) */
    size_t cap;
    uint32_t *layers[PX_ISO_MAX];       /* per-band premultiplied ARGB buffers for isolated blend groups */
    size_t layer_cap[PX_ISO_MAX];       /* allocated uint32_t words per layer buffer */
    PxlBandBuf litbuf;                  /* lazy per-band G-buffer for lit Groups */
} Scratch;
static Scratch scratch[PXW_MAX_WORKERS];
static int diag_check;                  /* SOFIA_PIXEL_LIGHT_CHECK (px_diag_init) */
static int diag_plain;                  /* SOFIA_PIXEL_LIGHT_PLAIN: compare to generic paths */
static void prof_take(PxlBandBuf *b);   /* a band buffer's profile and check numbers into the totals */
static struct Part *parts;             /* px_compose: each object's place on the screen, in drawing order */
static size_t nparts, capparts;
static int parts_short;                 /* a part found no room: the frame is drawn object by object */
static int nupdaters;                   /* objects on the screen whose class has a Sofia update() */
static int npressed;                    /* objects on the screen whose class has onTap or onTouch (4.2) */
typedef struct Press {                  /* a pointer that presses objects (4.2): the mouse's left button
                                           ([0]) or a finger */
    int on;                             /* held: a press is going on */
    long id;                            /* 0 the mouse, else the finger's (pixel.touches()) */
    Dobj *d;                            /* the object that keeps it (onTouch); NULL none. take_off lets go */
    int x, y;                           /* where its last event was */
} Press;
#define NPRESSES (1 + 2 * PX_TOUCHES)
static Press presses[NPRESSES];
static Dobj **upd_buf;                  /* reusable snapshot for px_update */
static int cap_upd;

/* ---------------------------------------------------------------- lists */

static int list_add(List *l, Dobj *d) {
    if (l->n == l->cap) {
        int cap = l->cap ? l->cap * 2 : 16;
        Dobj **more = (Dobj **)realloc(l->items, (size_t)cap * sizeof(Dobj *));
        if (more == NULL)
            return 0;
        l->items = more;
        l->cap = cap;
    }
    l->items[l->n++] = d;
    return 1;
}

static void list_take(List *l, Dobj *d) {
    int k;
    for (k = 0; k < l->n; k++)
        if (l->items[k] == d) {
            memmove(l->items + k, l->items + k + 1, (size_t)(l->n - k - 1) * sizeof(Dobj *));
            l->n--;
            return;
        }
}

static Pic *pics;                       /* the pictures in use */

static void pic_drop(Pic *p) {
    /* one holder less; the last one frees it (no Sofia call: a datafree may call it) */
    if (p == NULL || --p->refs > 0)
        return;
    if (p->prev != NULL)
        p->prev->next = p->next;
    else
        pics = p->next;
    if (p->next != NULL)
        p->next->prev = p->prev;
    free(p->pix);
    free(p->path);
    free(p);
}

/* the list an object is in */
static List *home(Dobj *d) {
    return d->parent != NULL ? &d->parent->kids : &d->stage->kids;
}

static int room_for(int more) {
    /* before the host takes more references: room in later for every reference it will hold */
    if (nheld + more > caplater) {
        int cap = caplater ? caplater : 16, *bigger;
        while (cap < nheld + more)
            cap *= 2;
        bigger = (int *)realloc(later, (size_t)cap * sizeof(int));
        if (bigger == NULL)
            return 0;
        later = bigger;
        caplater = cap;
    }
    return 1;
}

static void let_go(int ref) {
    /* a reference the host held: let go now, or during a phase after it (the phase's list may hold the
       object). later has room (room_for), so nothing here can fail */
    if (in_phase)
        later[nlater++] = ref;
    else {
        sf_unref(state, ref);
        nheld--;
    }
}

static void owner_gone(Dobj *d);
static void press_drop(const Dobj *d);
static void shift_drop(Dobj *d);
static void wave_drop(Dobj *d);
static void pulse_drop(Pulse **p);
static void anim_drop(Dobj *d);
static void body_drop(Body *bd);
static int worlds_room(sf_Call *c, Dobj *one, const List *to);
static void body_move_out(Dobj *d, const List *to);
static void body_move_in(Dobj *d);
static void bodies_frame(void);
static int body_busy(void);
static void bodies_free(void);
static void compose_free(void);
static uint64_t serials;                /* objects made */

/* removeWhenOut (규격.md 5장): the objects that go once they are out of the screen, each with its margin, in the
   order they asked. A list beside them (out_watch marks those in it), so an object stays the size it was */
typedef struct Watch {
    Dobj *d;
    double margin;
} Watch;
static Watch *watches;
static Dobj **outs;                     /* px_remove_outs: those out this frame (room for all the watches) */
static int nwatches, capwatches;

static void watch_drop(Dobj *d) {
    int k;
    for (k = nwatches - 1; k >= 0; k--)
        if (watches[k].d == d) {
            memmove(watches + k, watches + k + 1, (size_t)(nwatches - k - 1) * sizeof(Watch));
            nwatches--;
            break;
        }
    d->out_watch = 0;
}

static void take_off(Dobj *d) {
    /* off its list and let go; a group's children too, and the timers, the shift and the effects of each */
    int ref = d->ref;
    if (ref <= 0)
        return;
    while (d->kids.n > 0)
        take_off(d->kids.items[d->kids.n - 1]);
    if (d->ntimers > 0)
        owner_gone(d);
    shift_drop(d);
    wave_drop(d);
    pulse_drop(&d->flash);
    pulse_drop(&d->blink);
    anim_drop(d);
    if (d->body != NULL)
        body_drop(d->body);                     /* (its touching ends, without onLeave) */
    pic_drop(d->pic);                           /* (never shown again: getWidth, getFrame read the object's own) */
    d->pic = NULL;
    list_take(home(d), d);
    nupdaters -= d->has_update;
    d->has_update = 0;
    if (d->has_tap || d->has_touch) {
        press_drop(d);                          /* (its press goes to nobody, without a call) */
        npressed--;
        d->has_tap = d->has_touch = 0;
    }
    if (d->out_watch)
        watch_drop(d);
    d->parent = NULL;
    d->ref = -1;
    let_go(ref);
}

/* ---------------------------------------------------------------- arguments */

static Dobj *me(sf_Call *c) {
    return (Dobj *)sf_data(c);
}

static void ret_self(sf_Call *c) {
    sf_ret(c, sf_self(c));
}

static int hexval(char ch) {
    return ch >= '0' && ch <= '9' ? ch - '0' : ch >= 'a' && ch <= 'f' ? ch - 'a' + 10
         : ch >= 'A' && ch <= 'F' ? ch - 'A' + 10 : -1;
}

/* '#rrggbb', '#rrggbbaa', or 0xRRGGBBAA integer -> internal 0xAARRGGBB; 1 ok, 0 invalid */
int px_parse_color(sf_Value v, uint32_t *out) {
    if (sf_type(v) == SF_TYPE_STR) {
        size_t n;
        const char *s = sf_tostring(v, &n);
        uint32_t c = 0;
        size_t k;
        if (s == NULL || (n != 7 && n != 9) || s[0] != '#')
            return 0;
        for (k = 1; k < n; k++) {
            int h = hexval(s[k]);
            if (h < 0)
                return 0;
            c = (c << 4) | (uint32_t)h;
        }
        if (n == 7)
            c = (c << 8) | 0xFFu;
        *out = rgba_to_argb(c);
        return 1;
    }
    if (sf_type(v) == SF_TYPE_NUM) {
        double d = sf_tonumber(v);
        if (!isfinite(d) || d < 0.0 || d > 4294967295.0 || floor(d) != d)
            return 0;
        *out = rgba_to_argb((uint32_t)d);
        return 1;
    }
    return 0;
}

static int parse_color(sf_Value v, uint32_t *out) {
    return px_parse_color(v, out);
}

static void got_text(sf_Value v, char *out, size_t cap) {
    /* how a wrong value is shown: 'red' (a str, cut), 5, nil, or the type's name */
    size_t n;
    const char *s = sf_tostring(v, &n);
    switch (sf_type(v)) {
    case SF_TYPE_STR: snprintf(out, cap, "'%.*s%s'", n > 24 ? 24 : (int)n, s, n > 24 ? "..." : ""); break;
    case SF_TYPE_NUM: snprintf(out, cap, "%.14g", sf_tonumber(v)); break;
    case SF_TYPE_NIL: snprintf(out, cap, "nil"); break;
    case SF_TYPE_BOOL: snprintf(out, cap, "%s", sf_istrue(v) ? "true" : "false"); break;
    default: {
        static const char *const T[] = {"nil", "bool", "num", "str", "list", "dict", "func", "class", "obj"};
        snprintf(out, cap, "%s", T[sf_type(v)]);
    }
    }
}

/* a color argument: '#rrggbb', '#rrggbbaa', 0xRRGGBBAA, or (nil_ok) nil for none; where names the function */
static PxColor color_of(sf_Call *c, int i, const char *where, int nil_ok) {
    sf_Value v = sf_arg(c, i);
    uint32_t argb;
    char got[48];
    if (nil_ok && sf_type(v) == SF_TYPE_NIL)
        return NO_COLOR;
    if (parse_color(v, &argb)) {
        PxColor col = {argb, 1};
        return col;
    }
    got_text(v, got, sizeof got);
    sf_error(c, "argument %d of %s must be a color like '#ff8000', '#ff800080', or 0xff8000ff%s (got %s)",
             i + 1, where, nil_ok ? " or nil" : "", got);
    return NO_COLOR;
}

uint32_t px_color_arg(sf_Call *c, int i, const char *where) {
    return color_of(c, i, where, 0).argb;
}

static void ret_color(sf_Call *c, PxColor col) {
    if (!col.set) {
        sf_retnil(c);
        return;
    }
    sf_retnum(c, (double)argb_to_rgba(col.argb));
}

static int64_t int_in(sf_Call *c, int i, int64_t lo, int64_t hi) {
    int64_t v = sf_int(c, i);
    if (v < lo || v > hi) {
        if (hi == INT64_MAX)
            sf_argerror(c, i, "must be %lld or more", (long long)lo);
        sf_argerror(c, i, "must be from %lld to %lld", (long long)lo, (long long)hi);
    }
    return v;
}

/* ---------------------------------------------------------------- making one */

static void start(sf_Call *c, int kind) {
    /* the common part of every init: the place, its scene's list, the reference (once per object) */
    Dobj *d = me(c);
    int ref;
    if (d->magic == MAGIC)
        return;                                 /* (init again on the same object: it stays where it is) */
    d->kind = kind;
    d->x = px.w / 2;
    d->y = px.h / 2;
    d->rot = 0;
    d->alpha = d->sx = d->sy = 1;
    d->ax = d->ay = 0.5;
    d->fill = d->line = d->mul_tint = NO_COLOR;
    d->blend = BLEND_NORMAL;
    grad_clear(&d->grad);
    grad_clear(&d->tint_grad);
    d->lw = 1;
    d->color = 0xFFFFFFFFu;
    /* the reference first, then the list: a reference that runs out of memory leaves the host function at
       once, and nothing may be in a list yet then */
    if (!room_for(1))
        sf_error(c, "not enough memory");
    ref = sf_ref(sf_state(c), sf_self(c));
    if (ref == 0)
        sf_error(c, "not enough memory");
    nheld++;
    d->stage = cur;
    if (!list_add(&cur->kids, d)) {
        sf_unref(sf_state(c), ref);
        nheld--;
        sf_error(c, "not enough memory");
    }
    d->ref = ref;
    d->has_update = sf_member(sf_state(c), sf_self(c), "update") == SF_MSOFIA;
    nupdaters += d->has_update;
    d->has_tap = sf_member(sf_state(c), sf_self(c), "onTap") == SF_MSOFIA;
    d->has_touch = sf_member(sf_state(c), sf_self(c), "onTouch") == SF_MSOFIA;
    npressed += d->has_tap || d->has_touch;
    d->serial = ++serials;
    d->magic = MAGIC;
}

static PxlNormalMap *nmaps;             /* ref-counted cached PNG NormalMaps */
static PxlLitGroup *lit_groups;         /* per-frame active lit Groups */
static int nlit_groups, caplit_groups;
static int stat_lights, stat_occs, stat_quads, stat_lit_groups, stat_lit_fb;

static void nmap_drop(PxlNormalMap *nm) {
    if (nm == NULL || --nm->refs > 0)
        return;
    if (nm->path != NULL) {
        if (nm->prev != NULL)
            nm->prev->next = nm->next;
        else if (nmaps == nm)
            nmaps = nm->next;
        if (nm->next != NULL)
            nm->next->prev = nm->prev;
    }
    pxl_nmap_free(nm);
}

static void lit_defaults(PxLitExt *e) {
    memset(e, 0, sizeof *e);
    e->ambient = 0xFFFFFFu;
    e->norm_strength = 1.0;
    e->bevel_depth = 3.0;
    e->spec_tier = 2;
    e->occ_opacity = 255;
    e->occ_height = 40.0;
    e->occ_mask = 0xFFFFFFFFu;
    e->falloff = 2;
    e->light_color = 0xFFFFFFu;
    e->intensity = 1.0;
    e->radius = 128.0;
    e->height = 32.0;
    e->inner_cone = 30.0;
    e->outer_cone = 60.0;
    e->elevation = 45.0;
    e->light_mask = 0xFFFFFFFFu;
}

static PxLitExt *lit_ext(sf_Call *c, Dobj *d) {
    if (d->lit == NULL) {
        d->lit = (PxLitExt *)malloc(sizeof(PxLitExt));
        if (d->lit == NULL)
            sf_error(c, "not enough memory");
        lit_defaults(d->lit);
    }
    return d->lit;
}

static void drop_nmap(sf_State *S, PxLitExt *e) {
    /* let go of the NormalMap of setNormalMap / a sheet (its Sofia reference too) */
    if (e->nmap_ref != 0)
        sf_unref(S, e->nmap_ref);
    e->nmap_ref = 0;
    nmap_drop(e->nmap);
    e->nmap = NULL;
    e->nmap_from_sheet = 0;
}

static void lit_ext_free(sf_State *S, Dobj *d) {
    if (d->lit == NULL)
        return;
    if (S != NULL && d->lit->nmap_ref != 0)
        sf_unref(S, d->lit->nmap_ref);
    nmap_drop(d->lit->nmap);
    nmap_drop(d->lit->bevel_cache);
    free(d->lit->occ_pts);
    free(d->lit);
    d->lit = NULL;
}

static int litgroup_alloc(uint32_t ambient, uint8_t quantize, uint8_t debug_mode) {
    if (nlit_groups == caplit_groups) {
        int ncap = caplit_groups ? caplit_groups * 2 : 4;
        PxlLitGroup *nl = (PxlLitGroup *)realloc(lit_groups, (size_t)ncap * sizeof(PxlLitGroup));
        if (nl == NULL) {
            parts_short = 1;
            return -1;
        }
        memset(nl + caplit_groups, 0, (size_t)(ncap - caplit_groups) * sizeof(PxlLitGroup));
        lit_groups = nl;
        caplit_groups = ncap;
    }
    pxl_litgroup_reset(&lit_groups[nlit_groups], ambient, quantize, debug_mode);
    return nlit_groups++;
}

void px_light_stats(int *lights, int *occs, int *quads, int *lg_count, int *fallback) {
    if (lights != NULL) *lights = stat_lights;
    if (occs != NULL) *occs = stat_occs;
    if (quads != NULL) *quads = stat_quads;
    if (lg_count != NULL) *lg_count = stat_lit_groups;
    if (fallback != NULL) *fallback = stat_lit_fb;
}

static void dobj_free(sf_State *S, void *data) {
    Dobj *d = (Dobj *)data;
    lit_ext_free(S, d);
    free(d->pix);
    free(d->text);
    if (d->kind == K_TEXT) {
        px_font_drop(d->font);
        d->font = NULL;
    }
    free(d->kids.items);
    free(d->pts);
    free(d->cells);
    free(d->hpoly);
    free(d->grad);
    free(d->tint_grad);
    pic_drop(d->pic);
    if (d->anim != NULL) {                      /* (none on an object that was on the screen: remove dropped it) */
        free(d->anim->frames);
        free(d->anim);
    }
    d->pic = NULL;
    d->anim = NULL;
    d->pix = NULL;
    d->text = NULL;
    d->kids.items = NULL;
    d->pts = NULL;
    d->cells = NULL;
    d->hpoly = NULL;
    d->grad = NULL;
    d->tint_grad = NULL;
}

/* ---------------------------------------------------------------- common methods (3장) */

static double place_arg(sf_Call *c, int i) {
    /* x, y, rot, a scale: any number; with a body (5.5), a finite one */
    double v = sf_num(c, i);
    if (me(c)->body != NULL && !(v > -HUGE_VAL && v < HUGE_VAL))
        sf_argerror(c, i, "must not be nan or math.HUGE on an object with a body");
    return v;
}
static void m_setX(sf_Call *c) { me(c)->x = place_arg(c, 0); ret_self(c); }
static void m_setY(sf_Call *c) { me(c)->y = place_arg(c, 0); ret_self(c); }
static void m_setRot(sf_Call *c) { me(c)->rot = place_arg(c, 0); ret_self(c); }
static void m_setScaleX(sf_Call *c) { me(c)->sx = place_arg(c, 0); ret_self(c); }
static void m_setScaleY(sf_Call *c) { me(c)->sy = place_arg(c, 0); ret_self(c); }
/* the two that go together (규격.md 5장): a point, and a size the same both ways */
static void m_setXY(sf_Call *c) {
    Dobj *d = me(c);
    double x = place_arg(c, 0), y = place_arg(c, 1);
    d->x = x;
    d->y = y;
    ret_self(c);
}
static void m_setScale(sf_Call *c) {
    Dobj *d = me(c);
    d->sx = d->sy = place_arg(c, 0);
    ret_self(c);
}
/* the anchor (5장): any finite number, a ratio of the object's size */
static double anchor_of(sf_Call *c, int i) {
    double v = sf_num(c, i);
    if (!(v > -HUGE_VAL && v < HUGE_VAL))
        sf_argerror(c, i, "must not be nan or math.HUGE");
    return v;
}
static void m_setAnchorX(sf_Call *c) {
    double v = anchor_of(c, 0);
    me(c)->ax = v;
    ret_self(c);
}
static void m_setAnchorY(sf_Call *c) {
    double v = anchor_of(c, 0);
    me(c)->ay = v;
    ret_self(c);
}
static void m_setAnchor(sf_Call *c) {
    /* both looked at before either is kept: a wrong second leaves the first as it was */
    double x = anchor_of(c, 0), y = anchor_of(c, 1);
    Dobj *d = me(c);
    d->ax = x;
    d->ay = y;
    ret_self(c);
}
static void m_getAnchorX(sf_Call *c) { sf_retnum(c, me(c)->ax); }
static void m_getAnchorY(sf_Call *c) { sf_retnum(c, me(c)->ay); }

static void m_getX(sf_Call *c) { sf_retnum(c, me(c)->x); }
static void m_getY(sf_Call *c) { sf_retnum(c, me(c)->y); }
static void m_getRot(sf_Call *c) { sf_retnum(c, me(c)->rot); }
static void m_getScaleX(sf_Call *c) { sf_retnum(c, me(c)->sx); }
static void m_getScaleY(sf_Call *c) { sf_retnum(c, me(c)->sy); }
static void m_getAlpha(sf_Call *c) { sf_retnum(c, me(c)->alpha); }

/* the changes a second (5.1): any finite number; setD...(0) stops that one */
static double change_of(sf_Call *c) {
    double v = sf_num(c, 0);
    if (!(v > -HUGE_VAL && v < HUGE_VAL))
        sf_argerror(c, 0, "must not be nan or math.HUGE");
    return v;
}

static const char *const KINDNAME[] = {"static", "kinematic", "dynamic"};    /* a body's (5.5) */

static void set_change(sf_Call *c, double *field, unsigned bit) {
    Dobj *d = me(c);
    double v = change_of(c);
    static const char *const FN[] = {"setDx", "setDy", "", "setDrot"};
    if (d->body != NULL && v != 0 && (bit & 7u)) {    /* (5.5) */
        if (d->body->kind == 0)
            sf_error(c, "%s.%s on a static body, which does not move (a kinematic body does)", name_of(d), FN[bit - 1]);
        if (bit == 4 && d->body->kind == 2 && !d->body->rotate)
            sf_error(c, "%s.setDrot on a dynamic body that does not turn (setBody with rotate = true)", name_of(d));
    }
    *field = v;
    d->moving = *field != 0 ? d->moving | bit : d->moving & ~bit;
    ret_self(c);
}

static void m_setDx(sf_Call *c) { set_change(c, &me(c)->dx, 1); }
static void m_setDy(sf_Call *c) { set_change(c, &me(c)->dy, 2); }
static void m_setDrot(sf_Call *c) { set_change(c, &me(c)->drot, 4); }
static void m_setDalpha(sf_Call *c) { set_change(c, &me(c)->dalpha, 8); }
static void m_setDscaleX(sf_Call *c) { set_change(c, &me(c)->dsx, 16); }
static void m_setDscaleY(sf_Call *c) { set_change(c, &me(c)->dsy, 32); }
static void m_getDx(sf_Call *c) { sf_retnum(c, me(c)->dx); }
static void m_getDy(sf_Call *c) { sf_retnum(c, me(c)->dy); }
static void m_getDrot(sf_Call *c) { sf_retnum(c, me(c)->drot); }
static void m_getDalpha(sf_Call *c) { sf_retnum(c, me(c)->dalpha); }
static void m_getDscaleX(sf_Call *c) { sf_retnum(c, me(c)->dsx); }
static void m_getDscaleY(sf_Call *c) { sf_retnum(c, me(c)->dsy); }

static void m_stopMove(sf_Call *c) {
    /* all six changes back to 0 */
    Dobj *d = me(c);
    d->dx = d->dy = d->drot = d->dalpha = d->dsx = d->dsy = 0;
    d->moving = 0;
    ret_self(c);
}

static void m_setAlpha(sf_Call *c) {
    double a = sf_num(c, 0);
    if (!(a >= 0 && a <= 1))
        sf_argerror(c, 0, "must be from 0 to 1");
    me(c)->alpha = a;                           /* (hidden: the alpha show() gives back; it stays hidden) */
    ret_self(c);
}

static void m_setTint(sf_Call *c) {
    char where[40];
    Dobj *d = me(c);
    if (d->kind == K_LIGHT || d->kind == K_OCCLUDER)
        sf_error(c, "%s has no tint", name_of(d));
    snprintf(where, sizeof where, "%s.setTint", name_of(d));
    d->mul_tint = color_of(c, 0, where, 1);
    ret_self(c);
}

static void m_getTint(sf_Call *c) { ret_color(c, me(c)->mul_tint); }

static void m_setBlend(sf_Call *c) {
    Dobj *d = me(c);
    const char *s = sf_str(c, 0);
    int k;
    if (d->kind == K_LIGHT || d->kind == K_OCCLUDER)
        sf_error(c, "%s has no blend mode", name_of(d));
    for (k = 0; k < 4; k++) {
        if (strcmp(s, BLENDNAME[k]) == 0) {
            d->blend = (uint8_t)k;
            ret_self(c);
            return;
        }
    }
    sf_error(c, "argument 1 of %s.setBlend must be 'normal', 'add', 'multiply' or 'screen' (got '%s')",
             name_of(d), s);
}

static void m_getBlend(sf_Call *c) { sf_retstr(c, BLENDNAME[me(c)->blend]); }

static double finite_num_opt(sf_Call *c, int i, double def) {
    sf_Value v;
    double x;
    if (sf_isnil(c, i))
        return def;
    v = sf_arg(c, i);
    if (sf_type(v) != SF_TYPE_NUM)
        sf_argerror(c, i, "must be a number");
    x = sf_tonumber(v);
    if (!(x > -HUGE_VAL && x < HUGE_VAL))
        sf_argerror(c, i, "must not be nan or math.HUGE");
    return x;
}

static void grad_dir(double angle, double *norm, double *gx, double *gy) {
    double a = fmod(angle, 360.0);
    if (a < 0.0)
        a += 360.0;
    if (a == 0.0 || a >= 360.0)
        a = 0.0;                                /* avoid -0.0, and a hair below 0 rounding up to 360 */
    *norm = a;
    if (a == 0.0) {
        *gx = 1.0;
        *gy = 0.0;
    } else if (a == 90.0) {
        *gx = 0.0;
        *gy = 1.0;
    } else if (a == 180.0) {
        *gx = -1.0;
        *gy = 0.0;
    } else if (a == 270.0) {
        *gx = 0.0;
        *gy = -1.0;
    } else {
        double rad = a * (3.14159265358979323846 / 180.0);
        *gx = cos(rad);
        *gy = sin(rad);
    }
}

static void parse_stops_list(sf_Call *c, int argi, const char *where, PxGrad *tmp) {
    sf_Value list = sf_arg(c, argi);
    size_t n = sf_listlen(list), k;
    int paired;
    char got[48];
    if (n < 2 || n > PX_GRAD_MAX)
        sf_error(c, "argument %d of %s: needs 2 to %d stops (got %lld)", argi + 1, where, PX_GRAD_MAX, (long long)n);
    paired = sf_type(sf_listget(list, 0)) == SF_TYPE_LIST;
    tmp->nstops = (uint8_t)n;
    if (paired) {
        double prev = 0.0;
        for (k = 0; k < n; k++) {
            sf_Value item = sf_listget(list, k), pv, cv;
            double p;
            uint32_t col;
            if (sf_type(item) != SF_TYPE_LIST || sf_listlen(item) != 2) {
                got_text(item, got, sizeof got);
                sf_error(c, "argument %d of %s: stop %lld must be a {position, color} list (got %s)",
                         argi + 1, where, (long long)k, got);
            }
            pv = sf_listget(item, 0);
            cv = sf_listget(item, 1);
            if (sf_type(pv) != SF_TYPE_NUM) {
                got_text(pv, got, sizeof got);
                sf_error(c, "argument %d of %s: stop %lld position must be a number from 0 to 1 (got %s)",
                         argi + 1, where, (long long)k, got);
            }
            p = sf_tonumber(pv);
            if (!(p >= 0.0 && p <= 1.0 && p >= prev)) {
                got_text(pv, got, sizeof got);
                sf_error(c, "argument %d of %s: stop %lld position must be 0 to 1 and not less than the previous (got %s)",
                         argi + 1, where, (long long)k, got);
            }
            if (!parse_color(cv, &col)) {
                got_text(cv, got, sizeof got);
                sf_error(c, "argument %d of %s: stop %lld color must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got %s)",
                         argi + 1, where, (long long)k, got);
            }
            tmp->pos[k] = p;
            tmp->col[k] = col;
            prev = p;
        }
        tmp->default_pos = (uint8_t)(n == 2 && tmp->pos[0] == 0.0 && tmp->pos[1] == 1.0);
    } else {
        for (k = 0; k < n; k++) {
            sf_Value cv = sf_listget(list, k);
            uint32_t col;
            if (!parse_color(cv, &col)) {
                got_text(cv, got, sizeof got);
                sf_error(c, "argument %d of %s: stop %lld must be a color like '#ff8000', '#ff800080', or 0xff8000ff (got %s)",
                         argi + 1, where, (long long)k, got);
            }
            tmp->col[k] = col;
            tmp->pos[k] = k == 0 ? 0.0 : k == n - 1 ? 1.0 : (double)k / (double)(n - 1);
        }
        tmp->default_pos = (uint8_t)(n == 2);
    }
}

static void grad_store(sf_Call *c, PxGrad **slot, const PxGrad *tmp) {
    PxGrad *g = *slot;
    if (g == NULL) {
        g = (PxGrad *)malloc(sizeof(PxGrad));
        if (g == NULL)
            sf_error(c, "not enough memory");
        *slot = g;
    }
    *g = *tmp;
}

static void set_linear_grad(sf_Call *c, PxGrad **slot, const char *where) {
    PxGrad tmp;
    double angle;
    if (sf_isnil(c, 0) && sf_isnil(c, 1) && sf_isnil(c, 2)) {
        grad_clear(slot);
        ret_self(c);
        return;
    }
    memset(&tmp, 0, sizeof tmp);
    tmp.mode = GRAD_LINEAR;
    if (sf_type(sf_arg(c, 0)) == SF_TYPE_LIST) {
        if (!sf_isnil(c, 2))
            sf_error(c, "%s with a stops list takes at most 2 arguments (stops, angle)", where);
        parse_stops_list(c, 0, where, &tmp);
        angle = finite_num_opt(c, 1, 90.0);
    } else {
        tmp.nstops = 2;
        tmp.pos[0] = 0.0;
        tmp.pos[1] = 1.0;
        tmp.col[0] = color_of(c, 0, where, 0).argb;
        tmp.col[1] = color_of(c, 1, where, 0).argb;
        tmp.default_pos = 1;
        angle = finite_num_opt(c, 2, 90.0);
    }
    grad_dir(angle, &tmp.angle, &tmp.gx, &tmp.gy);
    grad_store(c, slot, &tmp);
    ret_self(c);
}

static void set_radial_grad(sf_Call *c, PxGrad **slot, const char *where) {
    PxGrad tmp;
    int base;
    if (sf_isnil(c, 0) && sf_isnil(c, 1) && sf_isnil(c, 2) && sf_isnil(c, 3) && sf_isnil(c, 4)) {
        grad_clear(slot);
        ret_self(c);
        return;
    }
    memset(&tmp, 0, sizeof tmp);
    tmp.mode = GRAD_RADIAL;
    if (sf_type(sf_arg(c, 0)) == SF_TYPE_LIST) {
        if (!sf_isnil(c, 4))
            sf_error(c, "%s with a stops list takes at most 4 arguments (stops, cx, cy, r)", where);
        parse_stops_list(c, 0, where, &tmp);
        base = 1;
    } else {
        tmp.nstops = 2;
        tmp.pos[0] = 0.0;
        tmp.pos[1] = 1.0;
        tmp.col[0] = color_of(c, 0, where, 0).argb;
        tmp.col[1] = color_of(c, 1, where, 0).argb;
        tmp.default_pos = 1;
        base = 2;
    }
    tmp.cx = finite_num_opt(c, base, 0.0);
    tmp.cy = finite_num_opt(c, base + 1, 0.0);
    if (!sf_isnil(c, base + 2)) {
        double r = finite_num_opt(c, base + 2, 0.0);
        if (!(r > 0.0))
            sf_argerror(c, base + 2, "must be greater than 0");
        tmp.r = r;
        tmp.has_r = 1;
    }
    grad_store(c, slot, &tmp);
    ret_self(c);
}

static void push_stops_list(sf_State *S, const PxGrad *g) {
    int k;
    sf_pushlist(S);
    for (k = 0; k < g->nstops; k++) {
        sf_pushlist(S);
        sf_pushnum(S, g->pos[k]);
        sf_append(S);
        sf_pushnum(S, (double)argb_to_rgba(g->col[k]));
        sf_append(S);
        sf_append(S);
    }
}

static void ret_linear_grad(sf_Call *c, const PxGrad *g) {
    sf_State *S = sf_state(c);
    if (g == NULL || g->mode != GRAD_LINEAR) {
        sf_retnil(c);
        return;
    }
    sf_pushlist(S);
    sf_pushnum(S, (double)argb_to_rgba(g->col[0]));
    sf_append(S);
    sf_pushnum(S, (double)argb_to_rgba(g->col[g->nstops - 1]));
    sf_append(S);
    sf_pushnum(S, g->angle);
    sf_append(S);
    if (!(g->nstops == 2 && g->default_pos)) {
        push_stops_list(S, g);
        sf_append(S);
    }
    sf_ret(c, sf_at(S, -1));
}

static void ret_radial_grad(sf_Call *c, const PxGrad *g) {
    sf_State *S = sf_state(c);
    if (g == NULL || g->mode != GRAD_RADIAL) {
        sf_retnil(c);
        return;
    }
    sf_pushlist(S);
    sf_pushnum(S, g->cx);
    sf_append(S);
    sf_pushnum(S, g->cy);
    sf_append(S);
    if (g->has_r)
        sf_pushnum(S, g->r);
    else
        sf_pushnil(S);
    sf_append(S);
    push_stops_list(S, g);
    sf_append(S);
    sf_ret(c, sf_at(S, -1));
}

static void m_setGradient(sf_Call *c) {
    char where[48];
    Dobj *d = me(c);
    snprintf(where, sizeof where, "%s.setGradient", name_of(d));
    set_linear_grad(c, &d->grad, where);
}

static void m_getGradient(sf_Call *c) { ret_linear_grad(c, me(c)->grad); }

static void m_setRadialGradient(sf_Call *c) {
    char where[48];
    Dobj *d = me(c);
    snprintf(where, sizeof where, "%s.setRadialGradient", name_of(d));
    set_radial_grad(c, &d->grad, where);
}

static void m_getRadialGradient(sf_Call *c) { ret_radial_grad(c, me(c)->grad); }

static void m_setTintGradient(sf_Call *c) {
    char where[48];
    Dobj *d = me(c);
    snprintf(where, sizeof where, "%s.setTintGradient", name_of(d));
    set_linear_grad(c, &d->tint_grad, where);
}

static void m_getTintGradient(sf_Call *c) { ret_linear_grad(c, me(c)->tint_grad); }

static void m_setTintRadialGradient(sf_Call *c) {
    char where[56];
    Dobj *d = me(c);
    snprintf(where, sizeof where, "%s.setTintRadialGradient", name_of(d));
    set_radial_grad(c, &d->tint_grad, where);
}

static void m_getTintRadialGradient(sf_Call *c) { ret_radial_grad(c, me(c)->tint_grad); }

static void m_hide(sf_Call *c) {
    /* drawn with alpha 0 from now on; the alpha is kept (getAlpha, setAlpha go on as before) */
    me(c)->hidden = 1;
    ret_self(c);
}

static void m_show(sf_Call *c) {
    /* drawn with its alpha again: the one it had, or the one setAlpha gave while it was hidden */
    me(c)->hidden = 0;
    ret_self(c);
}

static void m_remove(sf_Call *c) {
    state = sf_state(c);
    take_off(me(c));
}

static void m_toFront(sf_Call *c) {
    Dobj *d = me(c);
    if (d->ref > 0) {
        List *l = home(d);
        list_take(l, d);
        l->items[l->n++] = d;                   /* (the place it left) */
    }
    ret_self(c);
}

static void m_toBack(sf_Call *c) {
    Dobj *d = me(c);
    if (d->ref > 0) {
        List *l = home(d);
        list_take(l, d);
        memmove(l->items + 1, l->items, (size_t)l->n * sizeof(Dobj *));
        l->items[0] = d;
        l->n++;
    }
    ret_self(c);
}

static void m_setLayer(sf_Call *c) {
    /* (규격.md 5.3) to the top of that layer's list; one already in that list stays where it is. 'scene': an
       object in a scene stays in its scene; one from bg or ui goes where a new object would go (the scene
       whose code runs, else the scene shown or coming in). An object in a group goes with its group */
    static const char *const LAYER[] = {"bg", "scene", "ui"};
    Dobj *d = me(c);
    const char *name = sf_str(c, 0);
    size_t n = sf_strlen(c, 0);
    const char *kind = name_of(d);
    Stage *to;
    int k;
    for (k = 0; k < 3; k++)
        if (strlen(LAYER[k]) == n && memcmp(LAYER[k], name, n) == 0)
            break;
    if (k == 3) {
        char got[48];
        got_text(sf_arg(c, 0), got, sizeof got);
        sf_error(c, "argument 1 of %s.setLayer must be 'bg', 'scene' or 'ui' (got %s)", kind, got);
    }
    if (d->ref <= 0) {
        ret_self(c);                            /* (removed: nothing, as toFront) */
        return;
    }
    if (d->parent != NULL)
        sf_error(c, "%s.setLayer on an object in a group; set the layer of the group", kind);
    to = k == 0 ? &bglayer : k == 2 ? &uilayer : !is_layer(d->stage) ? d->stage : !is_layer(cur) ? cur : active;
    if (to != d->stage) {
        if (!worlds_room(c, d, &to->kids))
            sf_error(c, "%s.setLayer: no more physics worlds (bodies in at most %d lists at once)", kind,
                     PXB_MAX_WORLDS);
        if (!list_add(&to->kids, d))            /* (first: on no memory it is still where it was) */
            sf_error(c, "not enough memory");
        body_move_out(d, &to->kids);
        list_take(&d->stage->kids, d);
        d->stage = to;
        body_move_in(d);
    }
    ret_self(c);
}

static void m_getLayer(sf_Call *c) {
    Dobj *d = me(c);
    const Stage *s;
    if (d->ref <= 0) {
        sf_retnil(c);
        return;
    }
    s = scene_of(d);
    sf_retstr(c, s == &bglayer ? "bg" : s == &uilayer ? "ui" : "scene");
}

static void m_getGlobalXY(sf_Call *c);
static void m_globalToLocal(sf_Call *c);
static void m_addTimer(sf_Call *c);
static void m_removeAfter(sf_Call *c);
static void m_removeWhenOut(sf_Call *c);
static void m_shift(sf_Call *c);
static void m_stopShift(sf_Call *c);
static void m_pauseShift(sf_Call *c);
static void m_resumeShift(sf_Call *c);
static void m_wave(sf_Call *c);
static void m_stopWave(sf_Call *c);
static void m_flash(sf_Call *c);
static void m_stopFlash(sf_Call *c);
static void m_blink(sf_Call *c);
static void m_stopBlink(sf_Call *c);
static void m_hits(sf_Call *c);
static void m_hitsPoint(sf_Call *c);
static void m_setHitBox(sf_Call *c);
static void m_setHitCircle(sf_Call *c);
static void m_setHitPolygon(sf_Call *c);
static void m_getHitParts(sf_Call *c);
static void m_resetHitShape(sf_Call *c);
static void m_setTag(sf_Call *c);
static void m_getTag(sf_Call *c);
static void m_setBody(sf_Call *c);
static void m_removeBody(sf_Call *c);
static void m_getBody(sf_Call *c);
static void m_isOnGround(sf_Call *c);

#define COMMON                                                                                           \
    SF_FUNC("setX", m_setX, "n"), SF_FUNC("getX", m_getX, ""), SF_FUNC("setY", m_setY, "n"),               \
    SF_FUNC("getY", m_getY, ""), SF_FUNC("setRot", m_setRot, "n"), SF_FUNC("getRot", m_getRot, ""),         \
    SF_FUNC("setAlpha", m_setAlpha, "n"), SF_FUNC("getAlpha", m_getAlpha, ""),                             \
    SF_FUNC("setTint", m_setTint, "a"), SF_FUNC("getTint", m_getTint, ""),                                 \
    SF_FUNC("setBlend", m_setBlend, "s"), SF_FUNC("getBlend", m_getBlend, ""),                             \
    SF_FUNC("setScaleX", m_setScaleX, "n"), SF_FUNC("getScaleX", m_getScaleX, ""),                         \
    SF_FUNC("setScaleY", m_setScaleY, "n"), SF_FUNC("getScaleY", m_getScaleY, ""),                         \
    SF_FUNC("setXY", m_setXY, "nn"), SF_FUNC("setScale", m_setScale, "n"),                                 \
    SF_FUNC("remove", m_remove, ""), SF_FUNC("toFront", m_toFront, ""), SF_FUNC("toBack", m_toBack, ""),     \
    SF_FUNC("setLayer", m_setLayer, "s"), SF_FUNC("getLayer", m_getLayer, ""),                             \
    SF_FUNC("hide", m_hide, ""), SF_FUNC("show", m_show, ""),                                              \
    SF_FUNC("getGlobalXY", m_getGlobalXY, "|nn"), SF_FUNC("globalToLocal", m_globalToLocal, "nn"),          \
    SF_FUNC("addTimer", m_addTimer, "nf|n"), SF_FUNC("removeAfter", m_removeAfter, "n"),                    \
    SF_FUNC("removeWhenOut", m_removeWhenOut, "|n"),                                                           \
    SF_FUNC("setDx", m_setDx, "n"), SF_FUNC("getDx", m_getDx, ""), SF_FUNC("setDy", m_setDy, "n"),             \
    SF_FUNC("getDy", m_getDy, ""), SF_FUNC("setDrot", m_setDrot, "n"), SF_FUNC("getDrot", m_getDrot, ""),       \
    SF_FUNC("setDalpha", m_setDalpha, "n"), SF_FUNC("getDalpha", m_getDalpha, ""),                         \
    SF_FUNC("setDscaleX", m_setDscaleX, "n"), SF_FUNC("getDscaleX", m_getDscaleX, ""),                     \
    SF_FUNC("setDscaleY", m_setDscaleY, "n"), SF_FUNC("getDscaleY", m_getDscaleY, ""),                     \
    SF_FUNC("stopMove", m_stopMove, ""), SF_FUNC("shift", m_shift, "a|n"),                                 \
    SF_FUNC("stopShift", m_stopShift, ""), SF_FUNC("pauseShift", m_pauseShift, ""),                        \
    SF_FUNC("resumeShift", m_resumeShift, ""), SF_FUNC("wave", m_wave, "a|n"),                             \
    SF_FUNC("stopWave", m_stopWave, ""), SF_FUNC("flash", m_flash, "an|n"),                                \
    SF_FUNC("stopFlash", m_stopFlash, ""), SF_FUNC("blink", m_blink, "n|n"),                               \
    SF_FUNC("stopBlink", m_stopBlink, "")

static void m_setNormalMap(sf_Call *c);
static void m_getNormalMap(sf_Call *c);
static void m_setDome(sf_Call *c);
static void m_setBevel(sf_Call *c);
static void m_clearNormal(sf_Call *c);
static void m_setSpecular(sf_Call *c);
static void m_getSpecular(sf_Call *c);
static void m_setEmissive(sf_Call *c);
static void m_getEmissive(sf_Call *c);
static void m_setOccluder(sf_Call *c);
static void m_getOccluder(sf_Call *c);

/* the objects that have a size (not Group, not pixel.Display): their anchor (5장) and tint gradients */
#define ANCHOR                                                                                           \
    SF_FUNC("setAnchorX", m_setAnchorX, "n"), SF_FUNC("getAnchorX", m_getAnchorX, ""),                     \
    SF_FUNC("setAnchorY", m_setAnchorY, "n"), SF_FUNC("getAnchorY", m_getAnchorY, ""),                     \
    SF_FUNC("setAnchor", m_setAnchor, "nn"),                                                               \
    SF_FUNC("setTintGradient", m_setTintGradient, "a|aa"), SF_FUNC("getTintGradient", m_getTintGradient, ""), \
    SF_FUNC("setTintRadialGradient", m_setTintRadialGradient, "a|aaaa"),                                   \
    SF_FUNC("getTintRadialGradient", m_getTintRadialGradient, ""),                                         \
    SF_FUNC("setNormalMap", m_setNormalMap, "a"), SF_FUNC("getNormalMap", m_getNormalMap, ""),             \
    SF_FUNC("setDome", m_setDome, "|n"), SF_FUNC("setBevel", m_setBevel, "n|n"),                           \
    SF_FUNC("clearNormal", m_clearNormal, ""),                                                             \
    SF_FUNC("setSpecular", m_setSpecular, "n|n"), SF_FUNC("getSpecular", m_getSpecular, ""),               \
    SF_FUNC("setEmissive", m_setEmissive, "n"), SF_FUNC("getEmissive", m_getEmissive, ""),                 \
    SF_FUNC("setOccluder", m_setOccluder, "a"), SF_FUNC("getOccluder", m_getOccluder, "")

/* the same objects: their hit shape, tag and body (5.5) */
#define HIT                                                                                              \
    SF_FUNC("setHitBox", m_setHitBox, "nn|nn"), SF_FUNC("setHitCircle", m_setHitCircle, "n|nn"),            \
    SF_FUNC("setHitPolygon", m_setHitPolygon, "a"), SF_FUNC("getHitParts", m_getHitParts, ""),          \
    SF_FUNC("resetHitShape", m_resetHitShape, ""), SF_FUNC("hits", m_hits, "o"),                            \
    SF_FUNC("hitsPoint", m_hitsPoint, "nn"), SF_FUNC("setTag", m_setTag, "a"), SF_FUNC("getTag", m_getTag, ""), \
    SF_FUNC("setBody", m_setBody, "s|d"), SF_FUNC("removeBody", m_removeBody, ""),                         \
    SF_FUNC("getBody", m_getBody, ""), SF_FUNC("isOnGround", m_isOnGround, "")

/* ---------------------------------------------------------------- Image (4.1) */

const char *px_read_whole(sf_Call *c, const char *path, size_t limit, unsigned char **bytes, size_t *n) {
    /* a resource file whole (px.read_resource); a reason it cannot be read stops with an error worded as the
       file module's (표준함수모듈 8.3); "it is too large" is given back, for the caller's own message */
    int r = px.read_resource != NULL ? px.read_resource(path, limit, bytes, n) : PX_RES_REFUSED;
    switch (r) {
    case PX_RES_OK: return NULL;
    case PX_RES_TOOBIG: return "it is too large";
    case PX_RES_NOMEM: sf_error(c, "not enough memory"); return NULL;
    default:
        sf_error(c, "cannot read '%s': %s", path, r == PX_RES_NOFILE ? "no such file" : r == PX_RES_DENIED
                 ? "permission denied" : "the system refused it");
        return NULL;
    }
}

static Pic *pic_get(sf_Call *c, const char *path) {
    /* the picture of path, one reference more: the one in use, else read from the file */
    const char *why;
    uint8_t *bytes = NULL, *rgba = NULL;
    uint32_t *pix;
    size_t n = 0, i;
    int w, h;
    Pic *p;
    char *copy;
    for (p = pics; p != NULL; p = p->next)
        if (strcmp(p->path, path) == 0) {
            p->refs++;
            return p;
        }
    why = px_read_whole(c, path, (size_t)64 << 20, (unsigned char **)&bytes, &n);
    if (why != NULL)
        sf_error(c, "cannot read '%s' as PNG: %s", path, why);
    why = px_png_decode(bytes, n, &rgba, &w, &h);
    free(bytes);
    if (why != NULL)
        sf_error(c, "cannot read '%s' as PNG: %s", path, why);
    pix = (uint32_t *)malloc((size_t)w * (size_t)h * sizeof(uint32_t));
    p = (Pic *)calloc(1, sizeof(Pic));
    copy = (char *)malloc(strlen(path) + 1);
    if (pix == NULL || p == NULL || copy == NULL) {
        free(rgba);
        free(pix);
        free(p);
        free(copy);
        sf_error(c, "not enough memory");
    }
    for (i = 0; i < (size_t)w * (size_t)h; i++) {
        const uint8_t *q = rgba + i * 4;
        pix[i] = ((uint32_t)q[3] << 24) | ((uint32_t)q[0] << 16) | ((uint32_t)q[1] << 8) | q[2];
    }
    free(rgba);
    memcpy(copy, path, strlen(path) + 1);
    p->w = w;
    p->h = h;
    p->pix = pix;
    p->refs = 1;
    p->path = copy;
    p->next = pics;
    if (pics != NULL)
        pics->prev = p;
    pics = p;
    return p;
}

static void keep_pic(Dobj *d, Pic *p, int rx, int ry, int w, int h) {
    /* the object's picture and part from now on: kept before anything more can fail (its datafree lets go of
       it); init again lets go of the one before */
    Pic *old = d->pic;
    d->pic = p;
    d->rx = rx;
    d->ry = ry;
    d->w = w;
    d->h = h;
    d->shape_gen++;
    pic_drop(old);
    if (d->ref < 0) {                           /* (init again on a removed one: it is never shown) */
        pic_drop(d->pic);
        d->pic = NULL;
    }
}

/* ImageSheet (규격.md 6.9): a picture cut into frames fw x fh, numbered from 0 at the top left, along the
   rows; what is left at the right and the bottom is not used. No display object. Made once: its picture and
   frames never change, so the Sprites and Images made from it copy what they need. Its normal map
   (setNormalMap) is copied the same way: the Sprites and Images made (or made again by init) after it get it */
#define SHMAGIC 0x50585348u             /* an ImageSheet whose init ran */
#define NMMAGIC 0x50584e4du             /* a NormalMap whose init ran */

typedef struct NmapObj {
    uint32_t magic;
    PxlNormalMap *nm;
} NmapObj;

static PxlNormalMap *pending_nmap;      /* internal handoff for px.normalFromHeight / px.normalFromBevel */

static const NmapObj *nmap_of(sf_Value v) {
    const NmapObj *o = sf_type(v) == SF_TYPE_OBJ ? (const NmapObj *)sf_objdata(v) : NULL;
    return o != NULL && o->magic == NMMAGIC ? o : NULL;
}

static PxlNormalMap *nmap_get_png(sf_Call *c, const char *path, int flip_y) {
    const char *why;
    uint8_t *bytes = NULL, *rgba = NULL;
    size_t n = 0;
    int w, h;
    PxlNormalMap *nm;
    char *copy;
    for (nm = nmaps; nm != NULL; nm = nm->next)
        if (nm->path != NULL && nm->flip_y == (flip_y ? 1 : 0) && strcmp(nm->path, path) == 0) {
            nm->refs++;
            return nm;
        }
    why = px_read_whole(c, path, (size_t)64 << 20, (unsigned char **)&bytes, &n);
    if (why != NULL)
        sf_error(c, "cannot read '%s' as PNG: %s", path, why);
    why = px_png_decode(bytes, n, &rgba, &w, &h);
    free(bytes);
    if (why != NULL)
        sf_error(c, "cannot read '%s' as PNG: %s", path, why);
    nm = pxl_nmap_from_rgba(rgba, w, h, flip_y);
    free(rgba);
    if (nm == NULL)
        sf_error(c, "not enough memory");
    copy = (char *)malloc(strlen(path) + 1);
    if (copy == NULL) {
        pxl_nmap_free(nm);
        sf_error(c, "not enough memory");
    }
    memcpy(copy, path, strlen(path) + 1);
    nm->path = copy;
    nm->next = nmaps;
    if (nmaps != NULL)
        nmaps->prev = nm;
    nmaps = nm;
    return nm;
}

static int parse_flip_y_opt(sf_Call *c, int argi, const char *where) {
    sf_Value a;
    size_t it = 0, klen;
    const char *key;
    sf_Value val;
    int flip_y = 0;
    if (sf_isnil(c, argi))
        return 0;
    a = sf_arg(c, argi);
    if (sf_type(a) != SF_TYPE_DICT)
        sf_argerror(c, argi, "must be a dict");
    while (sf_nextkey(a, &it, &key, &klen, &val)) {
        if (klen == 5 && memcmp(key, "flipY", 5) == 0) {
            if (sf_type(val) != SF_TYPE_BOOL)
                sf_error(c, "%s: flipY must be a bool", where);
            flip_y = sf_istrue(val);
        } else {
            sf_error(c, "%s: unknown option '%.*s'", where, (int)klen, key);
        }
    }
    return flip_y;
}

static void nm_init(sf_Call *c) {
    NmapObj *o = (NmapObj *)sf_data(c);
    sf_Value a;
    int flip_y;
    if (o->magic == NMMAGIC)
        sf_error(c, "NormalMap.init: this NormalMap is made already; make a new px.NormalMap");
    if (pending_nmap != NULL) {
        o->nm = pending_nmap;
        pending_nmap = NULL;
        o->magic = NMMAGIC;
        return;
    }
    a = sf_arg(c, 0);
    flip_y = parse_flip_y_opt(c, 1, "argument 2 of NormalMap.init");
    if (sf_type(a) == SF_TYPE_STR) {
        const char *path = sf_path(c, 0);
        o->nm = nmap_get_png(c, path, flip_y);
        o->magic = NMMAGIC;
        return;
    }
    if (sf_type(a) == SF_TYPE_OBJ) {
        const Dobj *d = (const Dobj *)sf_objdata(a);
        if (d != NULL && d->magic == MAGIC && d->kind == K_DOTMAP && d->pix != NULL) {
            o->nm = pxl_nmap_from_argb(d->pix, d->w, d->h, flip_y);
            if (o->nm == NULL)
                sf_error(c, "not enough memory");
            o->magic = NMMAGIC;
            return;
        }
    }
    {
        char got[48];
        got_text(a, got, sizeof got);
        sf_error(c, "argument 1 of NormalMap.init must be a PNG path or a pixel.DotMap (got %s)", got);
    }
}

static void nm_free(sf_State *S, void *data) {
    NmapObj *o = (NmapObj *)data;
    (void)S;
    nmap_drop(o->nm);
    o->nm = NULL;
}

static void nm_getWidth(sf_Call *c) {
    const NmapObj *o = (const NmapObj *)sf_data(c);
    sf_retnum(c, o->nm != NULL ? o->nm->w : 0);
}

static void nm_getHeight(sf_Call *c) {
    const NmapObj *o = (const NmapObj *)sf_data(c);
    sf_retnum(c, o->nm != NULL ? o->nm->h : 0);
}

static const sf_Reg NORMALMAP[] = {SF_FUNC("init", nm_init, "|ad"), SF_FUNC("getWidth", nm_getWidth, ""),
                                   SF_FUNC("getHeight", nm_getHeight, ""), SF_END};

typedef struct Sheet {
    uint32_t magic;                     /* first, as every host object's (Group.add reads it) */
    Pic *pic;
    PxlNormalMap *nmap;
    int nmap_ref;
    int fw, fh, count, cols;
} Sheet;

static const Sheet *sheet_of(sf_Value v) {
    /* an ImageSheet made (its init ran), or NULL */
    const Sheet *s = sf_type(v) == SF_TYPE_OBJ ? (const Sheet *)sf_objdata(v) : NULL;
    return s != NULL && s->magic == SHMAGIC ? s : NULL;
}

static void take_sheet_nmap(sf_Call *c, Dobj *d, const Sheet *s) {
    /* Image(sheet, n) / Sprite(sheet), made or made again: the sheet's normal map (the whole sheet's, read at each
       frame's place), in place of one an earlier sheet gave; one of setNormalMap stays unless this sheet has one */
    sf_State *S = sf_state(c);
    PxLitExt *e = d->lit;
    int ref = 0;
    if (s == NULL || s->nmap == NULL) {         /* (s NULL: Image(path) made again) */
        if (e != NULL && e->nmap_from_sheet) {
            drop_nmap(S, e);
            if (e->norm_mode == PXL_NORM_MAP)
                e->norm_mode = PXL_NORM_NONE;
        }
        return;
    }
    e = lit_ext(c, d);
    if (s->nmap_ref != 0) {
        ref = sf_ref(S, sf_getref(S, s->nmap_ref));
        if (ref == 0)
            sf_error(c, "not enough memory");
    }
    drop_nmap(S, e);
    s->nmap->refs++;
    e->nmap = s->nmap;
    e->nmap_ref = ref;
    e->nmap_from_sheet = 1;
    nmap_drop(e->bevel_cache);
    e->bevel_cache = NULL;
    e->norm_mode = PXL_NORM_MAP;
}

static void img_init(sf_Call *c) {
    /* Image(path): the whole picture; Image(sheet, n): frame n of an ImageSheet, as a still picture */
    Dobj *d = me(c);
    sf_Value a = sf_arg(c, 0);
    const Sheet *s = sheet_of(a);
    Pic *p;
    if (sf_type(a) == SF_TYPE_STR) {
        const char *path = sf_path(c, 0);
        if (!sf_isnil(c, 1))
            sf_error(c, "Image takes a path, or a pixel.ImageSheet and a frame number");
        p = pic_get(c, path);
        keep_pic(d, p, 0, 0, p->w, p->h);
        take_sheet_nmap(c, d, NULL);
    } else if (s != NULL) {
        int64_t n;
        if (sf_isnil(c, 1))
            sf_error(c, "argument 2 of Image.init must be from 0 to %d (got nil)", s->count - 1);
        n = int_in(c, 1, 0, s->count - 1);
        s->pic->refs++;
        keep_pic(d, s->pic, (int)(n % s->cols) * s->fw, (int)(n / s->cols) * s->fh, s->fw, s->fh);
        take_sheet_nmap(c, d, s);
    } else {
        char got[48];
        got_text(a, got, sizeof got);
        sf_error(c, "argument 1 of Image.init must be a path or a pixel.ImageSheet (got %s)", got);
    }
    d->sub = 0;
    start(c, K_IMAGE);
}

static void rg_init(sf_Call *c) {
    /* ImageRegion(path, x, y, w, h) (규격.md 6.8): the part w x h of the picture from its point (x, y) */
    Dobj *d = me(c);
    const char *path = sf_path(c, 0);
    int64_t x = int_in(c, 1, 0, INT64_MAX), y = int_in(c, 2, 0, INT64_MAX);
    int64_t w = int_in(c, 3, 1, INT64_MAX), h = int_in(c, 4, 1, INT64_MAX);
    Pic *p = pic_get(c, path);
    if (w > p->w - x || h > p->h - y) {
        int pw = p->w, ph = p->h;
        pic_drop(p);
        sf_error(c, "the region %lld, %lld, %lld, %lld of '%s' goes outside the picture (%d x %d points)",
                 (long long)x, (long long)y, (long long)w, (long long)h, path, pw, ph);
    }
    keep_pic(d, p, (int)x, (int)y, (int)w, (int)h);
    d->sub = 1;
    start(c, K_IMAGE);
}

static void sh_init(sf_Call *c) {
    /* ImageSheet(path, fw, fh [, count]) */
    Sheet *s = (Sheet *)sf_data(c);
    const char *path;
    int64_t fw, fh, cells, count = 0;
    Pic *p;
    if (s->magic == SHMAGIC)
        sf_error(c, "ImageSheet.init: this sheet is made already; make a new px.ImageSheet");
    path = sf_path(c, 0);
    fw = int_in(c, 1, 1, INT64_MAX);
    fh = int_in(c, 2, 1, INT64_MAX);
    if (!sf_isnil(c, 3))
        count = sf_int(c, 3);                   /* (an integer: its range once the picture is known) */
    p = pic_get(c, path);
    if (fw > p->w || fh > p->h) {
        int pw = p->w, ph = p->h;
        pic_drop(p);
        sf_error(c, "a frame of %lld x %lld points does not fit in '%s' (%d x %d points)", (long long)fw,
                 (long long)fh, path, pw, ph);
    }
    cells = (int64_t)(p->w / fw) * (p->h / fh);
    if (sf_isnil(c, 3))
        count = cells;
    else if (count < 1 || count > cells) {
        pic_drop(p);                            /* (a sheet that failed holds no picture) */
        sf_argerror(c, 3, "must be from 1 to %lld", (long long)cells);
    }
    s->pic = p;
    s->fw = (int)fw;
    s->fh = (int)fh;
    s->cols = p->w / s->fw;
    s->count = (int)count;
    s->magic = SHMAGIC;
}

static void sheet_free(sf_State *S, void *data) {
    Sheet *s = (Sheet *)data;
    if (S != NULL && s->nmap_ref != 0)
        sf_unref(S, s->nmap_ref);
    s->nmap_ref = 0;
    nmap_drop(s->nmap);
    s->nmap = NULL;
    pic_drop(s->pic);
    s->pic = NULL;
}

static void sh_setNormalMap(sf_Call *c) {
    Sheet *s = (Sheet *)sf_data(c);
    sf_Value a = sf_arg(c, 0);
    sf_State *S = sf_state(c);
    if (s->magic != SHMAGIC)
        sf_error(c, "ImageSheet.setNormalMap: this sheet is not made yet");
    if (sf_type(a) == SF_TYPE_NIL) {
        if (s->nmap_ref != 0)
            sf_unref(S, s->nmap_ref);
        s->nmap_ref = 0;
        nmap_drop(s->nmap);
        s->nmap = NULL;
        ret_self(c);
        return;
    }
    {
        const NmapObj *o = nmap_of(a);
        int ref;
        if (o == NULL || o->nm == NULL) {
            char got[48];
            got_text(a, got, sizeof got);
            sf_error(c, "argument 1 of ImageSheet.setNormalMap must be a pixel.NormalMap or nil (got %s)", got);
        }
        if (o->nm->w != s->pic->w || o->nm->h != s->pic->h)
            sf_error(c, "argument 1 of ImageSheet.setNormalMap must be the sheet's size, %d x %d points (got %d x %d)",
                     s->pic->w, s->pic->h, o->nm->w, o->nm->h);
        ref = sf_ref(S, a);
        if (ref == 0)
            sf_error(c, "not enough memory");
        if (s->nmap_ref != 0)
            sf_unref(S, s->nmap_ref);
        nmap_drop(s->nmap);
        o->nm->refs++;
        s->nmap = o->nm;
        s->nmap_ref = ref;
    }
    ret_self(c);
}

static void sh_getNormalMap(sf_Call *c) {
    const Sheet *s = (const Sheet *)sf_data(c);
    if (s->nmap_ref != 0)
        sf_ret(c, sf_getref(sf_state(c), s->nmap_ref));
    else
        sf_retnil(c);
}

static void sh_getNumFrames(sf_Call *c) { sf_retnum(c, ((Sheet *)sf_data(c))->count); }
static void sh_getFrameWidth(sf_Call *c) { sf_retnum(c, ((Sheet *)sf_data(c))->fw); }
static void sh_getFrameHeight(sf_Call *c) { sf_retnum(c, ((Sheet *)sf_data(c))->fh); }

static const sf_Reg SHEET[] = {SF_FUNC("init", sh_init, "sii|i"), SF_FUNC("getNumFrames", sh_getNumFrames, ""),
                               SF_FUNC("getFrameWidth", sh_getFrameWidth, ""),
                               SF_FUNC("getFrameHeight", sh_getFrameHeight, ""),
                               SF_FUNC("setNormalMap", sh_setNormalMap, "a"),
                               SF_FUNC("getNormalMap", sh_getNormalMap, ""), SF_END};

static void bm_getWidth(sf_Call *c) { sf_retnum(c, me(c)->w); }
static void bm_getHeight(sf_Call *c) { sf_retnum(c, me(c)->h); }

static const sf_Reg IMAGE[] = {SF_FUNC("init", img_init, "a|i"), SF_FUNC("getWidth", bm_getWidth, ""),
                               SF_FUNC("getHeight", bm_getHeight, ""), ANCHOR, HIT, COMMON, SF_END};
static const sf_Reg IMAGEREGION[] = {SF_FUNC("init", rg_init, "siiii"), SF_FUNC("getWidth", bm_getWidth, ""),
                                     SF_FUNC("getHeight", bm_getHeight, ""), ANCHOR, HIT, COMMON, SF_END};

/* ---------------------------------------------------------------- DotMap (4.2) */

static void dm_init(sf_Call *c) {
    /* DotMap(rows): rows of colors or nil; DotMap(w, h): every point clear */
    Dobj *d = me(c);
    sf_Value a = sf_arg(c, 0);
    uint32_t *pix;
    int64_t w, h, y, x;
    char got[48];
    if (sf_type(a) == SF_TYPE_LIST) {
        if (!sf_isnil(c, 1))
            sf_error(c, "DotMap takes a list of rows, or a width and a height");
        h = (int64_t)sf_listlen(a);
        if (h < 1 || h > MAXSIDE)
            sf_error(c, "argument 1 of DotMap.init must hold 1 to %d rows (got %lld)", MAXSIDE, (long long)h);
        for (y = 0; y < h; y++) {               /* everything checked before anything is made */
            sf_Value row = sf_listget(a, (size_t)y);
            int64_t n = (int64_t)sf_listlen(row);
            if (sf_type(row) != SF_TYPE_LIST) {
                got_text(row, got, sizeof got);
                sf_error(c, "argument 1 of DotMap.init: row %lld must be a list of colors (got %s)", (long long)y, got);
            }
            if (y == 0 && (n < 1 || n > MAXSIDE))
                sf_error(c, "argument 1 of DotMap.init: row 0 must hold 1 to %d points (got %lld)", MAXSIDE,
                         (long long)n);
            if (y > 0 && n != (int64_t)sf_listlen(sf_listget(a, 0)))
                sf_error(c, "argument 1 of DotMap.init: row %lld has %lld points; row 0 has %lld", (long long)y,
                         (long long)n, (long long)sf_listlen(sf_listget(a, 0)));
            for (x = 0; x < n; x++) {
                sf_Value v = sf_listget(row, (size_t)x);
                uint32_t tmp;
                if (sf_type(v) != SF_TYPE_NIL && !parse_color(v, &tmp)) {
                    got_text(v, got, sizeof got);
                    sf_error(c, "argument 1 of DotMap.init: row %lld, point %lld must be a color like '#ff8000', "
                                "'#ff800080', or 0xff8000ff or nil (got %s)", (long long)y, (long long)x, got);
                }
            }
        }
        w = (int64_t)sf_listlen(sf_listget(a, 0));
    } else if (sf_type(a) == SF_TYPE_NUM) {
        w = int_in(c, 0, 1, MAXSIDE);
        if (sf_isnil(c, 1))
            sf_error(c, "DotMap takes a list of rows, or a width and a height");
        h = int_in(c, 1, 1, MAXSIDE);
    } else {
        got_text(a, got, sizeof got);
        sf_error(c, "argument 1 of DotMap.init must be a list of rows or a width (got %s)", got);
        return;
    }
    pix = (uint32_t *)calloc((size_t)w * (size_t)h, sizeof(uint32_t));
    if (pix == NULL)
        sf_error(c, "not enough memory");
    if (sf_type(a) == SF_TYPE_LIST)
        for (y = 0; y < h; y++)
            for (x = 0; x < w; x++) {
                sf_Value v = sf_listget(sf_listget(a, (size_t)y), (size_t)x);
                uint32_t argb = 0;
                if (sf_type(v) != SF_TYPE_NIL && parse_color(v, &argb) && (argb >> 24))
                    pix[y * w + x] = argb;
            }
    free(d->pix);
    d->pix = pix;
    d->w = (int)w;
    d->h = (int)h;
    d->shape_gen++;
    start(c, K_DOTMAP);
}

static void dm_point(sf_Call *c) {
    Dobj *d = me(c);
    double x = floor(sf_num(c, 0)), y = floor(sf_num(c, 1));
    PxColor col = color_of(c, 2, "DotMap.point", 1);
    if (d->pix != NULL && x >= 0 && x < d->w && y >= 0 && y < d->h) {
        d->pix[(size_t)y * (size_t)d->w + (size_t)x] = col.set && (col.argb >> 24) ? col.argb : 0;
        if (d->lit != NULL && d->lit->bevel_cache != NULL) {
            nmap_drop(d->lit->bevel_cache);
            d->lit->bevel_cache = NULL;
        }
    }
    ret_self(c);
}

static void dm_getPoint(sf_Call *c) {
    Dobj *d = me(c);
    double x = floor(sf_num(c, 0)), y = floor(sf_num(c, 1));
    uint32_t p;
    if (d->pix == NULL || !(x >= 0 && x < d->w && y >= 0 && y < d->h)) {
        sf_retnil(c);
        return;
    }
    p = d->pix[(size_t)y * (size_t)d->w + (size_t)x];
    if ((p >> 24) == 0)
        sf_retnil(c);
    else
        sf_retnum(c, (double)argb_to_rgba(p));
}

static void dm_clear(sf_Call *c) {
    Dobj *d = me(c);
    PxColor col = color_of(c, 0, "DotMap.clear", 1);
    uint32_t v = col.set && (col.argb >> 24) ? col.argb : 0;
    size_t i;
    for (i = 0; d->pix != NULL && i < (size_t)d->w * (size_t)d->h; i++)
        d->pix[i] = v;
    if (d->lit != NULL && d->lit->bevel_cache != NULL) {
        nmap_drop(d->lit->bevel_cache);
        d->lit->bevel_cache = NULL;
    }
    ret_self(c);
}

static const sf_Reg DOTMAP[] = {SF_FUNC("init", dm_init, "a|i"), SF_FUNC("getWidth", bm_getWidth, ""),
                                SF_FUNC("getHeight", bm_getHeight, ""), SF_FUNC("point", dm_point, "nna"),
                                SF_FUNC("getPoint", dm_getPoint, "nn"), SF_FUNC("clear", dm_clear, "|a"), ANCHOR, HIT, COMMON,
                                SF_END};

/* ---------------------------------------------------------------- Circle, Rect (4.3, 4.4) */

static void circle_init(sf_Call *c) {
    int64_t r = int_in(c, 0, 0, INT64_MAX);
    PxColor col = color_of(c, 1, "Circle.init", 1);
    Dobj *d = me(c);
    if (r > 1000000)
        r = 1000000;
    start(c, K_CIRCLE);
    d->r = (int)r;
    d->shape_gen++;
    d->fill = col;
}

static void rect_init(sf_Call *c) {
    int64_t w = int_in(c, 0, 0, INT64_MAX), h = int_in(c, 1, 0, INT64_MAX);
    PxColor col = color_of(c, 2, "Rect.init", 1);
    Dobj *d = me(c);
    start(c, K_RECT);
    d->rw = (int)(w > 1000000 ? 1000000 : w);
    d->rh = (int)(h > 1000000 ? 1000000 : h);
    d->shape_gen++;
    d->fill = col;
}

static const char *kind_of(sf_Call *c) { return name_of(me(c)); }

static void sh_setColor(sf_Call *c) {
    char where[32];
    Dobj *d = me(c);
    snprintf(where, sizeof where, "%s.setColor", kind_of(c));
    d->fill = color_of(c, 0, where, 1);
    grad_clear(&d->grad);
    ret_self(c);
}

static void sh_getColor(sf_Call *c) { ret_color(c, me(c)->fill); }

static void sh_setLineColor(sf_Call *c) {
    char where[32];
    snprintf(where, sizeof where, "%s.setLineColor", kind_of(c));
    me(c)->line = color_of(c, 0, where, 1);
    ret_self(c);
}

static void sh_getLineColor(sf_Call *c) { ret_color(c, me(c)->line); }

/* A setter of a shape keeps what it may change (keep), changes it, and calls redo: if the shape cannot be laid
   out again (too big, no memory), it is put back as it was, its picture too, and the setter stops with the
   error (규격.md 6.7) */
typedef struct Was {
    int r, rw, rh, lw, sides, npts;
    double ratio, corner, head, tailw, tailh;
    double *pts;
} Was;
static void keep(const Dobj *d, Was *w);
static void redo(sf_Call *c, Dobj *d, const Was *w);

static void sh_setLineWidth(sf_Call *c) {
    int64_t w = int_in(c, 0, 1, INT64_MAX);
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->lw = (int)(w > 1000000 ? 1000000 : w);
    redo(c, d, &was);
}

static void sh_getLineWidth(sf_Call *c) { sf_retnum(c, me(c)->lw); }

static void ci_setRadius(sf_Call *c) {
    int64_t r = int_in(c, 0, 0, INT64_MAX);
    Dobj *d = me(c);
    d->r = (int)(r > 1000000 ? 1000000 : r);
    d->shape_gen++;
    ret_self(c);
}

static void ci_getRadius(sf_Call *c) { sf_retnum(c, me(c)->r); }

static void re_setWidth(sf_Call *c) {
    int64_t w = int_in(c, 0, 0, INT64_MAX);
    Dobj *d = me(c);
    d->rw = (int)(w > 1000000 ? 1000000 : w);
    d->shape_gen++;
    ret_self(c);
}

static void re_setHeight(sf_Call *c) {
    int64_t h = int_in(c, 0, 0, INT64_MAX);
    Dobj *d = me(c);
    d->rh = (int)(h > 1000000 ? 1000000 : h);
    d->shape_gen++;
    ret_self(c);
}


#define SHAPE                                                                                              \
    SF_FUNC("setColor", sh_setColor, "a"), SF_FUNC("getColor", sh_getColor, ""),                           \
    SF_FUNC("setGradient", m_setGradient, "a|aa"), SF_FUNC("getGradient", m_getGradient, ""),              \
    SF_FUNC("setRadialGradient", m_setRadialGradient, "a|aaaa"),                                           \
    SF_FUNC("getRadialGradient", m_getRadialGradient, ""),                                                 \
    SF_FUNC("setLineColor", sh_setLineColor, "a"), SF_FUNC("getLineColor", sh_getLineColor, ""),            \
    SF_FUNC("setLineWidth", sh_setLineWidth, "i"), SF_FUNC("getLineWidth", sh_getLineWidth, "")

/* ---------------------------------------------------------------- the shapes of corner points (6.7) */

static double corner_of(const Dobj *d) {
    double lim = (d->rw < d->rh ? d->rw : d->rh) / 2.0, r = d->corner >= 0 ? d->corner : (d->rw < d->rh ? d->rw : d->rh) * 0.2;
    return r > lim ? lim : r;
}
static double head_of(const Dobj *d) { return d->head >= 0 ? d->head : d->rw; }
static double tailw_of(const Dobj *d) {
    double t = d->tailw >= 0 ? d->tailw : d->rw / 2.0;
    return t > d->rw ? d->rw : t;
}
static double tailh_of(const Dobj *d) { return d->tailh >= 0 ? d->tailh : d->rw; }

static int make_points(const Dobj *d, double *out) {
    /* its corner points (x y pairs) into out, their number back; out NULL: only the number */
    switch (d->sub) {
    case S_POLYGON: return pxs_polygon(d->r, d->sides, out);
    case S_STAR: return pxs_star(d->r, d->sides, d->ratio, out);
    case S_HEART: return pxs_heart(d->r, out);
    case S_ROUNDRECT: return pxs_roundrect(d->rw, d->rh, corner_of(d), out);
    case S_ARROW: return pxs_arrow(d->rw, head_of(d), tailw_of(d), tailh_of(d), out);
    default:
        if (out != NULL)
            memcpy(out, d->pts, (size_t)d->npts * 2 * sizeof(double));
        return d->npts;
    }
}

static void keep(const Dobj *d, Was *w) {
    w->r = d->r;
    w->rw = d->rw;
    w->rh = d->rh;
    w->lw = d->lw;
    w->sides = d->sides;
    w->npts = d->npts;
    w->ratio = d->ratio;
    w->corner = d->corner;
    w->head = d->head;
    w->tailw = d->tailw;
    w->tailh = d->tailh;
    w->pts = d->pts;
}

static void put_back(Dobj *d, const Was *w) {
    /* (new points freed) */
    if (d->pts != w->pts)
        free(d->pts);
    d->r = w->r;
    d->rw = w->rw;
    d->rh = w->rh;
    d->lw = w->lw;
    d->sides = w->sides;
    d->npts = w->npts;
    d->ratio = w->ratio;
    d->corner = w->corner;
    d->head = w->head;
    d->tailw = w->tailw;
    d->tailh = w->tailh;
    d->pts = w->pts;
}

static int lay_shape(Dobj *d, int *gw, int *gh) {
    /* lays its corner points on its point grid again: 1 done; 0 no memory, -1 too big (*gw x *gh): d unchanged */
    int n = make_points(d, NULL), rc;
    double *xy = (double *)malloc((size_t)n * 2 * sizeof(double)), ou, ov;
    unsigned char *cells = NULL;
    if (xy == NULL)
        return 0;
    make_points(d, xy);
    rc = pxs_raster(xy, n, d->lw, gw, gh, &ou, &ov, &cells);
    free(xy);
    if (rc != 1)
        return rc;
    free(d->cells);
    d->cells = cells;
    d->gw = *gw;
    d->gh = *gh;
    d->ou = ou;
    d->ov = ov;
    d->shape_gen++;
    return 1;
}

static void lay_error(sf_Call *c, int sub, int rc, int gw, int gh) {
    if (rc == 0)
        sf_error(c, "not enough memory");
    sf_error(c, "this %s would be %dx%d points; a shape is at most %d points a side (draw it smaller and use "
                "setScale)", SHAPENAME[sub], gw, gh, PXS_MAXSIDE);
}

static void redo(sf_Call *c, Dobj *d, const Was *w) {
    int gw = 0, gh = 0, rc;
    if (d->kind == K_SHAPE && d->magic == MAGIC && (rc = lay_shape(d, &gw, &gh)) != 1) {
        put_back(d, w);
        lay_error(c, d->sub, rc, gw, gh);
    }
    if (d->pts != w->pts)
        free(w->pts);
    ret_self(c);
}

static void read_points(sf_Call *c, int i, const char *where, double **out, int *nout) {
    /* argument i: a list of 3 or more points {x, y} (numbers) */
    sf_Value v = sf_arg(c, i);
    size_t n = sf_listlen(v), k;
    char got[48];
    double *xy;
    if (sf_type(v) != SF_TYPE_LIST) {
        got_text(v, got, sizeof got);
        sf_error(c, "argument %d of %s must be a list of points like {x, y} (got %s)", i + 1, where, got);
    }
    if (n < 3 || n > 100000)
        sf_error(c, "argument %d of %s must have 3 to 100000 points (got %lu)", i + 1, where, (unsigned long)n);
    for (k = 0; k < n; k++) {
        sf_Value p = sf_listget(v, k), x = sf_listget(p, 0), y = sf_listget(p, 1);
        if (sf_type(p) != SF_TYPE_LIST || sf_listlen(p) != 2 || sf_type(x) != SF_TYPE_NUM
            || sf_type(y) != SF_TYPE_NUM || !isfinite(sf_tonumber(x)) || !isfinite(sf_tonumber(y))) {
            if (sf_type(p) == SF_TYPE_LIST && sf_listlen(p) == 2)     /* (the number that is not one) */
                got_text(sf_type(x) == SF_TYPE_NUM && isfinite(sf_tonumber(x)) ? y : x, got, sizeof got);
            else if (sf_type(p) == SF_TYPE_LIST)
                snprintf(got, sizeof got, "a list of %lu", (unsigned long)sf_listlen(p));
            else
                got_text(p, got, sizeof got);
            sf_error(c, "point %lu of %s must be {x, y}, two numbers (got %s)", (unsigned long)k, where, got);
        }
    }
    xy = (double *)malloc(n * 2 * sizeof(double));
    if (xy == NULL)
        sf_error(c, "not enough memory");
    for (k = 0; k < n; k++) {
        sf_Value p = sf_listget(v, k);
        xy[2 * k] = sf_tonumber(sf_listget(p, 0));
        xy[2 * k + 1] = sf_tonumber(sf_listget(p, 1));
    }
    *out = xy;
    *nout = (int)n;
}

static void begin_shape(sf_Call *c, Dobj *d, const Was *w, int sub, PxColor fill) {
    /* the common part of a shape's init, its own fields set (kept in w before) */
    int gw = 0, gh = 0, rc, was = d->sub;
    d->sub = sub;
    if (d->magic != MAGIC)
        d->lw = 1;
    if ((rc = lay_shape(d, &gw, &gh)) != 1) {
        put_back(d, w);
        d->sub = was;
        lay_error(c, sub, rc, gw, gh);
    }
    if (d->pts != w->pts)
        free(w->pts);
    start(c, K_SHAPE);
    d->fill = fill;
}

static void shape_init(sf_Call *c) {
    Dobj *d = me(c);
    PxColor col = color_of(c, 1, "Shape.init", 1);
    double *xy;
    int n;
    Was was;
    read_points(c, 0, "Shape.init", &xy, &n);
    keep(d, &was);
    d->pts = xy;
    d->npts = n;
    begin_shape(c, d, &was, S_SHAPE, col);
}

static void polygon_init(sf_Call *c) {
    int64_t r = int_in(c, 0, 0, INT64_MAX), n = int_in(c, 1, 3, 1000);
    PxColor col = color_of(c, 2, "Polygon.init", 1);
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->r = (int)(r > 1000000 ? 1000000 : r);
    d->sides = (int)n;
    begin_shape(c, d, &was, S_POLYGON, col);
}

static void star_init(sf_Call *c) {
    int64_t r = int_in(c, 0, 0, INT64_MAX);
    PxColor col = color_of(c, 1, "Star.init", 1);
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->r = (int)(r > 1000000 ? 1000000 : r);
    d->sides = 5;
    d->ratio = 0.5;
    begin_shape(c, d, &was, S_STAR, col);
}

static void heart_init(sf_Call *c) {
    int64_t r = int_in(c, 0, 0, INT64_MAX);
    PxColor col = color_of(c, 1, "Heart.init", 1);
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->r = (int)(r > 1000000 ? 1000000 : r);
    begin_shape(c, d, &was, S_HEART, col);
}

static void roundrect_init(sf_Call *c) {
    int64_t w = int_in(c, 0, 0, INT64_MAX), h = int_in(c, 1, 0, INT64_MAX);
    PxColor col = color_of(c, 2, "RoundRect.init", 1);
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->rw = (int)(w > 1000000 ? 1000000 : w);
    d->rh = (int)(h > 1000000 ? 1000000 : h);
    d->corner = -1;
    begin_shape(c, d, &was, S_ROUNDRECT, col);
}

static void arrow_init(sf_Call *c) {
    int64_t w = int_in(c, 0, 0, INT64_MAX);
    PxColor col = color_of(c, 1, "Arrow.init", 1);
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->rw = (int)(w > 1000000 ? 1000000 : w);
    d->head = d->tailw = d->tailh = -1;
    begin_shape(c, d, &was, S_ARROW, col);
}

static int64_t size_in(sf_Call *c, int i) {
    int64_t v = int_in(c, i, 0, INT64_MAX);
    return v > 1000000 ? 1000000 : v;
}

static void no_points(sf_Call *c, const char *what) {
    /* setPoints, getPoints on a shape that is not made of the program's points */
    Dobj *d = me(c);
    const char *k = kind_of(c);
    if (d->kind == K_SHAPE && d->magic == MAGIC)
        sf_error(c, "%s.%s: a %s makes its own corner points; make a px.Shape for points of your own", k, what, k);
    sf_error(c, "%s.%s: a %s is not made of corner points; px.Shape is", k, what, k);
}

static void sh_setPoints(sf_Call *c) {
    Dobj *d = me(c);
    char where[40];
    double *xy;
    int n;
    Was was;
    if (d->kind != K_SHAPE || d->sub != S_SHAPE || d->magic != MAGIC)
        no_points(c, "setPoints");
    snprintf(where, sizeof where, "%s.setPoints", kind_of(c));
    read_points(c, 0, where, &xy, &n);
    keep(d, &was);
    d->pts = xy;
    d->npts = n;
    redo(c, d, &was);
}

static void sh_getPoints(sf_Call *c) {
    /* a new list of {x, y}: the points as given (Shape), or as the shape makes them */
    sf_State *S = sf_state(c);
    Dobj *d = me(c);
    double *xy;
    int n, k;
    if (d->kind != K_SHAPE || d->magic != MAGIC)
        no_points(c, "getPoints");
    n = make_points(d, NULL);
    xy = (double *)sf_buffer(c, (size_t)n * 2 * sizeof(double));  /* (the VM frees it: the stack calls below
                                                                     jump out when memory runs out) */
    make_points(d, xy);
    sf_pushlist(S);
    for (k = 0; k < n; k++) {
        sf_pushlist(S);
        sf_pushnum(S, xy[2 * k]);
        sf_append(S);
        sf_pushnum(S, xy[2 * k + 1]);
        sf_append(S);
        sf_append(S);
    }
    sf_ret(c, sf_at(S, -1));
}

static void sh_getWidth(sf_Call *c) {
    /* its size in points: a Circle 2r + 1, a Rect as set, a shape of corner points its grid */
    const Dobj *d = me(c);
    sf_retnum(c, d->kind == K_CIRCLE ? 2.0 * d->r + 1 : d->kind == K_RECT ? d->rw : d->kind == K_SHAPE ? d->gw : 0);
}

static void sh_getHeight(sf_Call *c) {
    const Dobj *d = me(c);
    sf_retnum(c, d->kind == K_CIRCLE ? 2.0 * d->r + 1 : d->kind == K_RECT ? d->rh : d->kind == K_SHAPE ? d->gh : 0);
}

/* Polygon, Star, Heart: the radius; Polygon: the corners; Star: the spikes, the inner ratio */
static void po_setRadius(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->r = (int)size_in(c, 0);
    redo(c, d, &was);
}
static void po_getRadius(sf_Call *c) { sf_retnum(c, me(c)->r); }

static void po_setSides(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->sides = (int)int_in(c, 0, 3, 1000);
    redo(c, d, &was);
}
static void po_getSides(sf_Call *c) { sf_retnum(c, me(c)->sides); }

static void st_setSpikes(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->sides = (int)int_in(c, 0, 2, 1000);
    redo(c, d, &was);
}

static void st_setRatio(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    double f = sf_num(c, 0);
    if (!(f > 0 && f <= 1))
        sf_argerror(c, 0, "must be more than 0 and at most 1");
    d->ratio = f;
    redo(c, d, &was);
}
static void st_getRatio(sf_Call *c) { sf_retnum(c, me(c)->ratio); }

/* RoundRect, Arrow: the width (rw); RoundRect: the height (rh), the corners' radius */
static void rr_setWidth(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->rw = (int)size_in(c, 0);
    redo(c, d, &was);
}

static void rr_setHeight(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->rh = (int)size_in(c, 0);
    redo(c, d, &was);
}

static void rr_setCornerRadius(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    double r = sf_num(c, 0);
    if (!(r >= 0 && r <= 1000000))
        sf_argerror(c, 0, "must be from 0 to 1000000");
    d->corner = r;
    redo(c, d, &was);
}
static void rr_getCornerRadius(sf_Call *c) { sf_retnum(c, corner_of(me(c))); }

static void ar_setHeadHeight(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->head = (double)size_in(c, 0);
    redo(c, d, &was);
}
static void ar_getHeadHeight(sf_Call *c) { sf_retnum(c, head_of(me(c))); }

static void ar_setTailWidth(sf_Call *c) {
    Dobj *d = me(c);
    double t = sf_num(c, 0);
    Was was;
    if (!(t >= 0 && t <= 1000000))
        sf_argerror(c, 0, "must be from 0 to 1000000");
    keep(d, &was);
    d->tailw = t;
    redo(c, d, &was);
}
static void ar_getTailWidth(sf_Call *c) { sf_retnum(c, tailw_of(me(c))); }

static void ar_setTailHeight(sf_Call *c) {
    Dobj *d = me(c);
    Was was;
    keep(d, &was);
    d->tailh = (double)size_in(c, 0);
    redo(c, d, &was);
}
static void ar_getTailHeight(sf_Call *c) { sf_retnum(c, tailh_of(me(c))); }

#define POINTS                                                                                             \
    SF_FUNC("setPoints", sh_setPoints, "a"), SF_FUNC("getPoints", sh_getPoints, ""),                       \
    SF_FUNC("getWidth", sh_getWidth, ""), SF_FUNC("getHeight", sh_getHeight, "")
#define RADIUS SF_FUNC("setRadius", po_setRadius, "i"), SF_FUNC("getRadius", po_getRadius, "")

static const sf_Reg SHAPEREG[] = {SF_FUNC("init", shape_init, "a|a"), POINTS, SHAPE, ANCHOR, HIT, COMMON, SF_END};
static const sf_Reg CIRCLE[] = {SF_FUNC("init", circle_init, "i|a"), SF_FUNC("setRadius", ci_setRadius, "i"),
                                SF_FUNC("getRadius", ci_getRadius, ""), POINTS, SHAPE, ANCHOR, HIT, COMMON, SF_END};
static const sf_Reg RECT[] = {SF_FUNC("init", rect_init, "ii|a"), SF_FUNC("setWidth", re_setWidth, "i"),
                              SF_FUNC("setHeight", re_setHeight, "i"), POINTS, SHAPE, ANCHOR, HIT, COMMON, SF_END};
static const sf_Reg POLYGON[] = {SF_FUNC("init", polygon_init, "ii|a"), RADIUS,
                                 SF_FUNC("setSides", po_setSides, "i"), SF_FUNC("getSides", po_getSides, ""),
                                 POINTS, SHAPE, ANCHOR, HIT, COMMON, SF_END};
static const sf_Reg STAR[] = {SF_FUNC("init", star_init, "i|a"), RADIUS, SF_FUNC("setSpikes", st_setSpikes, "i"),
                              SF_FUNC("getSpikes", po_getSides, ""), SF_FUNC("setRatio", st_setRatio, "n"),
                              SF_FUNC("getRatio", st_getRatio, ""), POINTS, SHAPE, ANCHOR, HIT, COMMON, SF_END};
static const sf_Reg HEART[] = {SF_FUNC("init", heart_init, "i|a"), RADIUS, POINTS, SHAPE, ANCHOR, HIT, COMMON, SF_END};
static const sf_Reg ROUNDRECT[] = {SF_FUNC("init", roundrect_init, "ii|a"), SF_FUNC("setWidth", rr_setWidth, "i"),
                                   SF_FUNC("setHeight", rr_setHeight, "i"),
                                   SF_FUNC("setCornerRadius", rr_setCornerRadius, "n"),
                                   SF_FUNC("getCornerRadius", rr_getCornerRadius, ""), POINTS, SHAPE, ANCHOR, HIT, COMMON,
                                   SF_END};
static const sf_Reg ARROW[] = {SF_FUNC("init", arrow_init, "i|a"), SF_FUNC("setWidth", rr_setWidth, "i"),
                               SF_FUNC("setHeadHeight", ar_setHeadHeight, "i"),
                               SF_FUNC("getHeadHeight", ar_getHeadHeight, ""),
                               SF_FUNC("setTailWidth", ar_setTailWidth, "n"),
                               SF_FUNC("getTailWidth", ar_getTailWidth, ""),
                               SF_FUNC("setTailHeight", ar_setTailHeight, "i"),
                               SF_FUNC("getTailHeight", ar_getTailHeight, ""), POINTS, SHAPE, ANCHOR, HIT, COMMON, SF_END};


/* ---------------------------------------------------------------- Text (4.5) */

/* a Text's font at its size (6.5; px_font.h): the font (NULL in the object: 'basic'), its size (0: the font's
   own), the scale its points are drawn at, a line's height, and where each line's top is below the one before
   (the line and setLineSpacing's points; at least 1) */
typedef struct Face {
    PxFont *f;
    int size, scale, line, step;
} Face;

static void face_make(Face *fc, PxFont *f, int size, int lspace) {
    fc->f = f != NULL ? f : px_font_builtin("basic");
    fc->size = size > 0 ? size : px_font_default(fc->f);
    fc->line = px_font_line(fc->f, fc->size, &fc->scale);
    fc->step = fc->line + lspace > 1 ? fc->line + lspace : 1;
}

/* the text laid out in lines of at most `wrap` points (0: no limit): each paragraph (between '\n') breaks at
   the last space that fits, inside a word only when the word alone is longer than a line (a line holds one
   glyph at least); spaces at a break are dropped. fn gets each line (row, bytes); the number of lines comes
   back, or -1: not enough memory (a font file's glyphs) */
typedef int (*LineFn)(void *ud, int row, const char *s, size_t n);

static int64_t advance(Face *fc, uint32_t cp) {
    /* the points the pen moves for cp; < 0: not enough memory */
    PxGlyph g;
    if (!px_font_glyph(fc->f, fc->size, cp, &g))
        return -1;
    return (int64_t)g.adv * fc->scale;
}

static int layout(Face *fc, const char *s, size_t n, int wrap, LineFn fn, void *ud) {
    int rows = 0;
    size_t p = 0;
    for (;;) {
        size_t e = p, a = p;
        while (e < n && s[e] != '\n')
            e++;
        if (a == e && !fn(ud, rows++, s + a, 0))        /* an empty paragraph: one empty line */
            return -1;
        while (a < e) {
            size_t k = a, space = 0, end, len;
            int64_t x = 0;
            int cols = 0, has_space = 0;
            while (k < e) {
                size_t at = k;
                int64_t adv = advance(fc, px_next_cp(s, e, &k));
                if (adv < 0)
                    return -1;
                if (wrap > 0 && cols > 0 && x + adv > wrap) {
                    k = at;                     /* it does not fit */
                    break;
                }
                if (s[at] == ' ' && at > a) {
                    space = at;
                    has_space = 1;
                }
                x += adv;
                cols++;
            }
            if (k >= e)
                end = e;                        /* the rest fits */
            else if (s[k] == ' ')
                end = k;                        /* full, and a space comes next */
            else if (has_space)
                end = space;                    /* back to the last space */
            else
                end = k;                        /* one long word: cut it */
            len = end - a;
            while (len > 0 && s[a + len - 1] == ' ')
                len--;
            if (!fn(ud, rows++, s + a, len))
                return -1;
            a = end;
            while (a < e && s[a] == ' ')
                a++;
        }
        if (e >= n)
            break;
        p = e + 1;
    }
    return rows;
}

typedef struct Measure {
    Face *fc;
    int64_t widest;
} Measure;

static int measure_line(void *ud, int row, const char *s, size_t n) {
    Measure *m = (Measure *)ud;
    size_t i = 0;
    int64_t x = 0;
    (void)row;
    while (i < n) {
        int64_t adv = advance(m->fc, px_next_cp(s, n, &i));
        if (adv < 0)
            return 0;
        x += adv;
    }
    if (x > m->widest)
        m->widest = x;
    return 1;
}

typedef struct Paint {
    Face *fc;
    uint32_t *pix;
    int w, h;
} Paint;

static int paint_line(void *ud, int row, const char *s, size_t n) {
    /* each glyph's points, scale x scale screen points each, cut at the edges of the text's points */
    Paint *p = (Paint *)ud;
    Face *fc = p->fc;
    int64_t x = 0, y = (int64_t)row * fc->step;
    size_t i = 0;
    int k = fc->scale;
    while (i < n) {
        PxGlyph g;
        int r, q, a, b;
        if (!px_font_glyph(fc->f, fc->size, px_next_cp(s, n, &i), &g))
            return 0;
        for (r = 0; r < g.h; r++)
            for (q = 0; q < g.w; q++) {
                int64_t X = x + (int64_t)(g.x + q) * k, Y = y + (int64_t)(g.y + r) * k;
                if (!g.bits[r * g.w + q])
                    continue;
                for (b = 0; b < k; b++)
                    for (a = 0; a < k; a++)
                        if (X + a >= 0 && Y + b >= 0 && X + a < p->w && Y + b < p->h)
                            p->pix[(size_t)(Y + b) * (size_t)p->w + (size_t)(X + a)] = 0xFF000000u;
            }
        x += (int64_t)g.adv * k;
    }
    return 1;
}

enum { TX_DONE, TX_NOMEM, TX_LARGE };
#define TEXT_LIMIT ((int64_t)8 << 20)   /* a Text's points at most (and its width, its height) */

static int text_make(Dobj *d, Face *fc, const char *s, size_t n, int wrap, int64_t *bw, int64_t *bh) {
    /* the points of text s in face fc, laid out (wrap), into d: its pix, w (the wrap width, or the widest line)
       and h (the lines' steps and the last line). TX_DONE; else d is as it was (TX_LARGE: *bw x *bh points) */
    Measure m;
    Paint p;
    int rows;
    int64_t w, h;
    uint32_t *pix = NULL;
    m.fc = fc;
    m.widest = 0;
    rows = layout(fc, s, n, wrap, measure_line, &m);
    if (rows < 0)
        return TX_NOMEM;
    w = wrap > 0 ? wrap : m.widest;
    h = (int64_t)(rows - 1) * fc->step + fc->line;
    *bw = w;
    *bh = h;
    if (w > TEXT_LIMIT || h > TEXT_LIMIT || w * h > TEXT_LIMIT)
        return TX_LARGE;
    if (w > 0) {
        pix = (uint32_t *)calloc((size_t)w * (size_t)h, sizeof(uint32_t));
        if (pix == NULL)
            return TX_NOMEM;
        p.fc = fc;
        p.pix = pix;
        p.w = (int)w;
        p.h = (int)h;
        if (layout(fc, s, n, wrap, paint_line, &p) < 0) {
            free(pix);
            return TX_NOMEM;
        }
    }
    free(d->pix);
    d->pix = pix;
    d->w = (int)w;
    d->h = (int)h;
    d->shape_gen++;
    return TX_DONE;
}

static void text_fail(sf_Call *c, int r, int64_t w, int64_t h) {
    if (r == TX_LARGE)
        sf_error(c, "Text is too large (%lld x %lld points)", (long long)w, (long long)h);
    sf_error(c, "not enough memory");
}

static void text_again(sf_Call *c, Dobj *d, PxFont *f, int size, int lspace, int wrap) {
    /* its points again with these (its own text): then they are its own; else an error and it is as it was */
    Face fc;
    int64_t w, h;
    int r;
    face_make(&fc, f, size, lspace);
    r = text_make(d, &fc, d->text != NULL ? d->text : "", d->text != NULL ? d->textlen : 0, wrap, &w, &h);
    if (r != TX_DONE)
        text_fail(c, r, w, h);
    d->font = f;
    d->fsize = size;
    d->lspace = lspace;
    d->wrap = wrap;
}

static void text_set(sf_Call *c, Dobj *d, int i) {
    const char *s = sf_str(c, i);
    size_t n = sf_strlen(c, i);
    char *copy = (char *)malloc(n + 1);
    Face fc;
    int64_t w, h;
    int r;
    if (copy == NULL)
        sf_error(c, "not enough memory");
    memcpy(copy, s, n);
    copy[n] = 0;
    face_make(&fc, d->font, d->fsize, d->lspace);
    r = text_make(d, &fc, copy, n, d->wrap, &w, &h);
    if (r != TX_DONE) {
        free(copy);
        text_fail(c, r, w, h);
    }
    free(d->text);
    d->text = copy;
    d->textlen = n;
}

static void text_init(sf_Call *c) {
    uint32_t col = sf_isnil(c, 1) ? 0xFFFFFFFFu : color_of(c, 1, "Text.init", 0).argb;
    Dobj *d = me(c);
    text_set(c, d, 0);
    start(c, K_TEXT);
    d->color = col;
}

static void tx_setText(sf_Call *c) { text_set(c, me(c), 0); ret_self(c); }

static void tx_getText(sf_Call *c) {
    Dobj *d = me(c);
    sf_retlstr(c, d->text != NULL ? d->text : "", d->text != NULL ? d->textlen : 0);
}

static void tx_setColor(sf_Call *c) {
    Dobj *d = me(c);
    d->color = color_of(c, 0, "Text.setColor", 0).argb;
    grad_clear(&d->grad);
    ret_self(c);
}
static void tx_getColor(sf_Call *c) { sf_retnum(c, (double)argb_to_rgba(me(c)->color)); }

static void tx_setWidth(sf_Call *c) {
    Dobj *d = me(c);
    int wrap = sf_isnil(c, 0) ? 0 : (int)int_in(c, 0, PX_FONT_W, 100000);
    text_again(c, d, d->font, d->fsize, d->lspace, wrap);
    ret_self(c);
}

static int font_size(sf_Call *c, int i, PxFont *f) {
    /* a size for font f: from 1 to PX_FONT_MAX_SIZE points, a multiple of a built-in font's own */
    int64_t v = int_in(c, i, 1, PX_FONT_MAX_SIZE);
    int unit = px_font_unit(f);
    if (unit > 0 && v % unit != 0)
        sf_argerror(c, i, "must be a multiple of %d for the font '%s'", unit, px_font_name(f));
    return (int)v;
}

static void tx_setFont(sf_Call *c) {
    /* setFont(name [, size]): a built-in font by its name, or a font file by its path (one with a '.') */
    Dobj *d = me(c);
    const char *name = sf_str(c, 0);
    PxFont *f, *old = d->font;
    int size;
    if (strlen(name) != sf_strlen(c, 0) || strchr(name, '.') == NULL) {
        f = px_font_builtin(name);
        if (f == NULL || strlen(name) != sf_strlen(c, 0)) {
            char got[48];
            got_text(sf_arg(c, 0), got, sizeof got);
            sf_error(c, "argument 1 of Text.setFont must be %s or the path of a font file like 'fonts/my.ttf' (got %s)",
                     px_font_builtins, got);
        }
        size = sf_isnil(c, 1) ? px_font_default(f) : font_size(c, 1, f);
    } else {
        const char *path = sf_path(c, 0), *why;
        unsigned char *bytes = NULL;
        size_t n = 0;
        size = sf_isnil(c, 1) ? PX_FONT_FILE_DEFAULT : (int)int_in(c, 1, 1, PX_FONT_MAX_SIZE);
        f = px_font_loaded(path);
        if (f == NULL) {                        /* (no reference held while an error can come) */
            why = px_read_whole(c, path, (size_t)64 << 20, &bytes, &n);
            if (why != NULL)
                sf_error(c, "cannot read '%s' as a font: %s", path, why);
            f = px_font_load(path, bytes, n, &why);
            if (f == NULL) {
                if (strcmp(why, "not enough memory") == 0)
                    sf_error(c, "not enough memory");
                sf_error(c, "cannot read '%s' as a font: %s", path, why);
            }
        }
    }
    {
        Face fc;
        int64_t w, h;
        int r;
        face_make(&fc, f, size, d->lspace);
        r = text_make(d, &fc, d->text != NULL ? d->text : "", d->text != NULL ? d->textlen : 0, d->wrap, &w, &h);
        if (r != TX_DONE) {
            px_font_drop(f);
            text_fail(c, r, w, h);
        }
    }
    d->font = f;
    d->fsize = size;
    px_font_drop(old);
    ret_self(c);
}

static void tx_getFont(sf_Call *c) {
    Dobj *d = me(c);
    sf_retstr(c, px_font_name(d->font != NULL ? d->font : px_font_builtin("basic")));
}

static void tx_setFontSize(sf_Call *c) {
    Dobj *d = me(c);
    PxFont *f = d->font != NULL ? d->font : px_font_builtin("basic");
    text_again(c, d, d->font, font_size(c, 0, f), d->lspace, d->wrap);
    ret_self(c);
}

static void tx_getFontSize(sf_Call *c) {
    Dobj *d = me(c);
    Face fc;
    face_make(&fc, d->font, d->fsize, d->lspace);
    sf_retnum(c, fc.size);
}

static void tx_setLineSpacing(sf_Call *c) {
    Dobj *d = me(c);
    text_again(c, d, d->font, d->fsize, (int)int_in(c, 0, -1000, 1000), d->wrap);
    ret_self(c);
}

static void tx_getLineSpacing(sf_Call *c) { sf_retnum(c, me(c)->lspace); }

static const sf_Reg TEXT[] = {SF_FUNC("init", text_init, "s|a"), SF_FUNC("setText", tx_setText, "s"),
                              SF_FUNC("getText", tx_getText, ""), SF_FUNC("setColor", tx_setColor, "a"),
                              SF_FUNC("getColor", tx_getColor, ""), SF_FUNC("setGradient", m_setGradient, "a|aa"),
                              SF_FUNC("getGradient", m_getGradient, ""),
                              SF_FUNC("setRadialGradient", m_setRadialGradient, "a|aaaa"),
                              SF_FUNC("getRadialGradient", m_getRadialGradient, ""),
                              SF_FUNC("setWidth", tx_setWidth, "|i"),
                              SF_FUNC("getWidth", bm_getWidth, ""), SF_FUNC("getHeight", bm_getHeight, ""),
                              SF_FUNC("setFont", tx_setFont, "s|i"), SF_FUNC("getFont", tx_getFont, ""),
                              SF_FUNC("setFontSize", tx_setFontSize, "i"), SF_FUNC("getFontSize", tx_getFontSize, ""),
                              SF_FUNC("setLineSpacing", tx_setLineSpacing, "i"),
                              SF_FUNC("getLineSpacing", tx_getLineSpacing, ""), ANCHOR, HIT, COMMON, SF_END};

/* ---------------------------------------------------------------- Group (4.6) */

static void group_init(sf_Call *c) { start(c, K_GROUP); }

static void gr_add(sf_Call *c) {
    Dobj *g = me(c);
    int k, n = sf_nargs(c), oom = 0;
    if (g->ref <= 0)
        sf_error(c, "Group.add on a removed group");
    for (k = 0; k < n; k++) {                   /* all checked first */
        sf_Value v = sf_arg(c, k);
        Dobj *d = sf_type(v) == SF_TYPE_OBJ ? (Dobj *)sf_objdata(v) : NULL, *up;
        char got[48];
        if (d == NULL || d->magic != MAGIC) {
            got_text(v, got, sizeof got);
            sf_error(c, "argument %d of Group.add must be a display object of pixel (got %s)", k + 1, got);
        }
        if (d->ref <= 0)
            sf_error(c, "argument %d of Group.add was removed; make a new one", k + 1);
        for (up = g; up != NULL; up = up->parent)
            if (up == d)
                sf_error(c, "argument %d of Group.add holds this group; a group cannot go into itself", k + 1);
    }
    if (!worlds_room(c, NULL, &g->kids))
        sf_error(c, "Group.add: no more physics worlds (bodies in at most %d lists at once)", PXB_MAX_WORLDS);
    for (k = 0; k < n; k++)                     /* (the bodies leave their worlds first: a world less, then one
                                                   more) */
        body_move_out((Dobj *)sf_objdata(sf_arg(c, k)), &g->kids);
    for (k = 0; k < n && !oom; k++) {
        Dobj *d = (Dobj *)sf_objdata(sf_arg(c, k));
        List *from = home(d);
        list_take(from, d);
        if (!list_add(&g->kids, d)) {
            list_add(from, d);                  /* (the list it left had room for it a moment ago) */
            oom = 1;
            break;
        }
        d->parent = g;
        d->x = d->y = 0;                        /* at the group's (0, 0), as luasopia */
    }
    for (k = 0; k < n; k++)
        body_move_in((Dobj *)sf_objdata(sf_arg(c, k)));
    if (oom)
        sf_error(c, "not enough memory");
    ret_self(c);
}

static void gr_clear(sf_Call *c) {
    Dobj *g = me(c);
    state = sf_state(c);
    while (g->kids.n > 0)
        take_off(g->kids.items[g->kids.n - 1]);
    ret_self(c);
}

static void gr_getChild(sf_Call *c) {
    Dobj *g = me(c);
    int64_t k = sf_int(c, 0);
    if (k < 0 || k >= g->kids.n)
        sf_retnil(c);
    else
        sf_ret(c, sf_getref(sf_state(c), g->kids.items[k]->ref));
}

static void gr_getNumChildren(sf_Call *c) { sf_retnum(c, me(c)->kids.n); }

static double size_arg(sf_Call *c, int i);
static double offset_arg(sf_Call *c, int i);

static void gr_setClip(sf_Call *c) {
    /* only what is in the box w x h about the group's (0, 0), moved (dx, dy), shows (6.6; the drawing: clip_make) */
    Dobj *g = me(c);
    double w = size_arg(c, 0), h = size_arg(c, 1), dx = offset_arg(c, 2), dy = offset_arg(c, 3);
    g->cw = w;
    g->ch = h;
    g->cdx = dx;
    g->cdy = dy;
    g->has_clip = 1;
    ret_self(c);
}

static void gr_removeClip(sf_Call *c) {
    me(c)->has_clip = 0;
    ret_self(c);
}

static uint8_t parse_dbg_mode(sf_Call *c, sf_Value v, const char *where) {
    const char *s;
    int k;
    if (sf_type(v) == SF_TYPE_NIL)
        return PXL_DBG_NONE;
    if (sf_type(v) != SF_TYPE_STR)
        sf_error(c, "%s: debug must be 'none', 'albedo', 'normal', 'lightmap' or 'shadow'", where);
    s = sf_tostring(v, NULL);
    for (k = 0; k < 5; k++)
        if (strcmp(s, DBGNAME[k]) == 0)
            return (uint8_t)k;
    sf_error(c, "%s: debug must be 'none', 'albedo', 'normal', 'lightmap' or 'shadow' (got '%s')", where, s);
    return PXL_DBG_NONE;
}

static void gr_setLighting(sf_Call *c) {
    /* setLighting(true | false | nil | {ambient=..., quantize=..., debug=...}) */
    Dobj *g = me(c);
    sf_Value a = sf_arg(c, 0);
    if (sf_type(a) == SF_TYPE_NIL || (sf_type(a) == SF_TYPE_BOOL && !sf_istrue(a))) {
        if (g->lit != NULL)
            g->lit->lit_enabled = 0;
        ret_self(c);
        return;
    }
    if (sf_type(a) == SF_TYPE_BOOL) {
        PxLitExt *e = lit_ext(c, g);
        e->lit_enabled = 1;
        ret_self(c);
        return;
    }
    if (sf_type(a) == SF_TYPE_DICT) {
        PxLitExt *e = lit_ext(c, g);
        size_t it = 0, klen;
        const char *key;
        sf_Value val;
        uint32_t ambient = e->ambient;          /* (as setLighting(true): white unless set, or the last one set) */
        uint8_t quantize = e->quantize;
        uint8_t debug_mode = e->debug_mode;
        while (sf_nextkey(a, &it, &key, &klen, &val)) {
            if (klen == 7 && memcmp(key, "ambient", 7) == 0) {
                uint32_t argb;
                if (!parse_color(val, &argb))
                    sf_error(c, "argument 1 of Group.setLighting: ambient must be a color");
                ambient = argb & 0xFFFFFFu;
            } else if (klen == 8 && memcmp(key, "quantize", 8) == 0) {
                double q;
                if (sf_type(val) != SF_TYPE_NUM)
                    sf_error(c, "argument 1 of Group.setLighting: quantize must be a number");
                q = sf_tonumber(val);
                if (!(q == 0.0 || (q >= 2.0 && q <= 32.0 && floor(q) == q)))
                    sf_error(c, "argument 1 of Group.setLighting: quantize must be 0 or an integer from 2 to 32");
                quantize = (uint8_t)q;
            } else if (klen == 5 && memcmp(key, "debug", 5) == 0) {
                debug_mode = parse_dbg_mode(c, val, "argument 1 of Group.setLighting");
            } else {
                sf_error(c, "argument 1 of Group.setLighting: unknown option '%.*s'", (int)klen, key);
            }
        }
        e->lit_enabled = 1;
        e->ambient = ambient;
        e->quantize = quantize;
        e->debug_mode = debug_mode;
        ret_self(c);
        return;
    }
    sf_argerror(c, 0, "must be a bool, dict, or nil");
}

static void gr_getLighting(sf_Call *c) {
    Dobj *g = me(c);
    sf_State *S = sf_state(c);
    if (g->lit == NULL || !g->lit->lit_enabled) {
        sf_retnil(c);
        return;
    }
    sf_pushdict(S);
    sf_pushnum(S, (double)argb_to_rgba(0xFF000000u | g->lit->ambient));
    sf_setkey(S, "ambient");
    sf_pushnum(S, (double)g->lit->quantize);
    sf_setkey(S, "quantize");
    sf_pushstr(S, DBGNAME[g->lit->debug_mode]);
    sf_setkey(S, "debug");
    sf_ret(c, sf_at(S, -1));
}

static void gr_setAmbient(sf_Call *c) {
    Dobj *g = me(c);
    PxColor col = color_of(c, 0, "Group.setAmbient", 0);
    PxLitExt *e = lit_ext(c, g);
    e->lit_enabled = 1;
    e->ambient = col.argb & 0xFFFFFFu;
    ret_self(c);
}

static const sf_Reg GROUP[] = {SF_FUNC("init", group_init, ""), SF_FUNC("add", gr_add, "o*"),
                               SF_FUNC("clear", gr_clear, ""), SF_FUNC("getChild", gr_getChild, "i"),
                               SF_FUNC("getNumChildren", gr_getNumChildren, ""),
                               SF_FUNC("setClip", gr_setClip, "nn|nn"), SF_FUNC("removeClip", gr_removeClip, ""),
                               SF_FUNC("setLighting", gr_setLighting, "a"), SF_FUNC("getLighting", gr_getLighting, ""),
                               SF_FUNC("setAmbient", gr_setAmbient, "a"),
                               COMMON, SF_END};

/* ---------------------------------------------------------------- Timer (7.1)

   Time is in seconds and goes by frames, as everything of the host: a frame is 1 / fps s. A timer of secs
   counts one a frame against secs * fps frames and fires when it gets there (a hair under counts: 1/60 s at
   60 fps is 1.0000000000000002 frames), at most once a frame (a timer shorter than a frame fires every
   frame). It starts counting with the frame after the one it was made or resumed in (made before the first
   frame: with the first), so a timer of secs made at time t fires on the first frame whose px.time() is
   t + secs or more. Timers fire in the order they were made, after the update methods.

   A running timer keeps its object (and the function) by references, so it runs without a variable; when
   it ends (its count reached, its function gave true, remove(), its object removed) they are let go.
   While a phase walks the list, an ended timer stays in it (marked) until the walk is over; one made
   during the phase is past the end of the walk and waits for the next frame. removeAfter's timers are not
   objects of Sofia: memory of their own, freed when they leave the list. */

#define TMAGIC 0x50585449u              /* a Tmr whose init ran */

typedef struct Tmr {
    uint32_t magic;
    int ref;                            /* its object, while it runs (0: removeAfter's, or ended) */
    int fref;                           /* the function, while it runs */
    double due, acc;                    /* acc grows 1 a frame; at due (secs * fps frames) it fires */
    double count, n;                    /* calls to make (an integer, or inf), calls made */
    long born;                          /* px.frame when made or resumed: it counts from the frame after */
    int paused, ended;
    int removes;                        /* removeAfter's: it removes its owner (malloc'd) */
    Dobj *owner;                        /* addTimer, removeAfter: ends when this object is removed */
} Tmr;

static Tmr **timers;                    /* the timers that run (and, during a walk, ended ones) */
static int ntimers, captimers;
static int walking;                     /* the list is being walked: ended timers stay until sweep() */

static int timer_add(Tmr *t) {
    if (ntimers == captimers) {
        int cap = captimers ? captimers * 2 : 16;
        Tmr **more = (Tmr **)realloc(timers, (size_t)cap * sizeof(Tmr *));
        if (more == NULL)
            return 0;
        timers = more;
        captimers = cap;
    }
    timers[ntimers++] = t;
    return 1;
}

static void sweep(void) {
    /* the ended timers out of the list */
    int k, j = 0;
    for (k = 0; k < ntimers; k++) {
        Tmr *t = timers[k];
        if (!t->ended)
            timers[j++] = t;
        else if (t->removes)
            free(t);
    }
    ntimers = j;
}

static void timer_end(Tmr *t) {
    /* it never fires again: off its owner, its references let go (after the phase, during one) */
    int ref = t->ref, fref = t->fref;
    if (t->ended)
        return;
    t->ended = 1;
    t->ref = t->fref = 0;
    if (t->owner != NULL) {
        t->owner->ntimers--;
        t->owner = NULL;
    }
    if (!walking)
        sweep();                                /* (no memory made before the references go) */
    if (fref > 0)
        let_go(fref);
    if (ref > 0)
        let_go(ref);
}

static void owner_gone(Dobj *d) {
    /* d is removed: its timers end */
    int k;
    walking++;
    for (k = 0; k < ntimers && d->ntimers > 0; k++)
        if (timers[k]->owner == d)
            timer_end(timers[k]);
    walking--;
    if (!walking)
        sweep();
}

static double secs_of(sf_Call *c, int i) {
    double secs = sf_num(c, i);
    if (!(secs > 0 && secs < HUGE_VAL))
        sf_argerror(c, i, "must be more than 0 and less than math.HUGE");
    return secs;
}

static double count_of(sf_Call *c, int i) {
    /* left out or nil: 1; math.HUGE: for ever */
    double n;
    if (sf_isnil(c, i))
        return 1;
    n = sf_num(c, i);
    if (n == HUGE_VAL)
        return n;
    if (!(n >= 1 && n <= 9007199254740992.0 && n == floor(n)))
        sf_argerror(c, i, "must be an integer 1 or more, or math.HUGE");
    return n;
}

static void start_timer(Tmr *t, double secs, double count) {
    t->due = secs * px.fps;
    t->acc = 0;
    t->count = count;
    t->n = 0;
    t->born = px.frame;
}

static void timer_init(sf_Call *c) {
    /* pixel.Timer(secs, f [, count]). Both references are taken before the timer goes into the list: one
       that runs out of memory leaves at once, and then the timer is in no list (its object goes away
       unseen, timer_free lets go of the function's reference if it got one) */
    Tmr *t = (Tmr *)sf_data(c);
    sf_State *S = sf_state(c);
    double secs = secs_of(c, 0), count = count_of(c, 2);
    int ref;
    if (t->magic == TMAGIC)
        return;                                 /* (init again on the same timer: it goes on as it was) */
    if (!room_for(2))
        sf_error(c, "not enough memory");
    t->fref = sf_ref(S, sf_arg(c, 1));
    if (t->fref == 0)
        sf_error(c, "not enough memory");
    nheld++;
    ref = sf_ref(S, sf_self(c));
    if (ref == 0 || !timer_add(t)) {
        if (ref != 0)
            sf_unref(S, ref);
        sf_unref(S, t->fref);
        t->fref = 0;
        nheld -= ref != 0 ? 2 : 1;
        sf_error(c, "not enough memory");
    }
    nheld++;
    t->ref = ref;
    start_timer(t, secs, count);
    t->magic = TMAGIC;
}

static void timer_free(sf_State *S, void *data) {
    /* a timer object going away: one that runs is never collected (it holds itself); this is a timer whose
       init stopped half way (no memory) */
    Tmr *t = (Tmr *)data;
    if (t->fref > 0 && t->magic != TMAGIC) {
        sf_unref(S, t->fref);
        nheld--;
    }
    t->fref = 0;
}

static void tm_pause(sf_Call *c) { ((Tmr *)sf_data(c))->paused = 1; ret_self(c); }
static void tm_resume(sf_Call *c) {
    /* it counts again from the next frame, whichever timer resumed it */
    Tmr *t = (Tmr *)sf_data(c);
    if (t->paused) {
        t->paused = 0;
        t->born = px.frame;
    }
    ret_self(c);
}

static void tm_remove(sf_Call *c) {
    Tmr *t = (Tmr *)sf_data(c);
    state = sf_state(c);
    if (t->magic == TMAGIC)
        timer_end(t);
}

static const sf_Reg TIMER[] = {SF_FUNC("init", timer_init, "nf|n"), SF_FUNC("pause", tm_pause, ""),
                               SF_FUNC("resume", tm_resume, ""), SF_FUNC("remove", tm_remove, ""), SF_END};

static void m_addTimer(sf_Call *c) {
    /* obj.addTimer(secs, f [, count]): a pixel.Timer that ends when obj is removed */
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    double secs = secs_of(c, 0), count = count_of(c, 2);
    Tmr *t;
    state = S;
    if (sf_pushhost(S, "pixel.Timer") != SF_OK || sf_pushnum(S, secs) != SF_OK || sf_push(S, sf_arg(c, 1)) != SF_OK
        || sf_pushnum(S, count) != SF_OK)
        sf_error(c, "not enough memory");
    if (sf_pcall(S, 3) != SF_OK) {              /* (the arguments were checked: no memory, or calls too deep) */
        const char *m = sf_tostring(sf_at(S, -1), NULL), *k;
        if (m == NULL)
            m = "not enough memory";
        for (k = m; *k != 0 && *k != ' '; k++)  /* its 'main.sf:4: ' off: sf_error puts the same place */
            if (k[0] == ':' && k[1] >= '0' && k[1] <= '9') {
                const char *e = k + 1;
                while (*e >= '0' && *e <= '9')
                    e++;
                if (e[0] == ':' && e[1] == ' ') {
                    m = e + 2;
                    break;
                }
            }
        sf_error(c, "%s", m);
    }
    t = (Tmr *)sf_objdata(sf_at(S, -1));
    if (d->ref > 0) {
        t->owner = d;
        d->ntimers++;
    } else
        timer_end(t);                           /* a removed object's timer: ended at once, it never fires */
    sf_ret(c, sf_at(S, -1));
}

static void m_removeAfter(sf_Call *c) {
    /* obj.removeAfter(secs): obj removed secs from now (a timer of its own, not an object of Sofia) */
    Dobj *d = me(c);
    double secs = secs_of(c, 0);
    if (d->ref > 0) {
        Tmr *t = (Tmr *)calloc(1, sizeof(Tmr));
        if (t == NULL || !timer_add(t)) {
            free(t);
            sf_error(c, "not enough memory");
        }
        start_timer(t, secs, 1);
        t->removes = 1;
        t->owner = d;
        t->magic = TMAGIC;
        d->ntimers++;
    }
    ret_self(c);
}

static void m_removeWhenOut(sf_Call *c) {
    /* obj.removeWhenOut([margin]): obj removed at the end of the first frame whose drawing would show nothing
       of it on the screen grown by margin on each side (0: the screen itself; px_remove_outs). Asked again,
       the new margin */
    Dobj *d = me(c);
    double margin = sf_isnil(c, 0) ? 0 : sf_num(c, 0);
    if (!(margin >= 0 && margin < HUGE_VAL))
        sf_argerror(c, 0, "must be 0 or more and less than math.HUGE");
    if (d->ref > 0 && d->out_watch) {
        int k;
        for (k = 0; k < nwatches; k++)
            if (watches[k].d == d)
                watches[k].margin = margin;
    } else if (d->ref > 0) {
        if (nwatches == capwatches) {
            int cap = capwatches < 64 ? 64 : capwatches * 2;
            Watch *nw = (Watch *)realloc(watches, (size_t)cap * sizeof(Watch));
            Dobj **no;
            if (nw == NULL)
                sf_error(c, "not enough memory");
            watches = nw;
            no = (Dobj **)realloc(outs, (size_t)cap * sizeof(Dobj *));
            if (no == NULL)
                sf_error(c, "not enough memory");
            outs = no;
            capwatches = cap;
        }
        watches[nwatches].d = d;
        watches[nwatches].margin = margin;
        nwatches++;
        d->out_watch = 1;
    }
    ret_self(c);
}

static const char *keep_error(sf_State *S, size_t *len) {
    /* the error message on the top, kept for the host (good until the next phase) */
    static char *msg;
    size_t l;
    const char *m = sf_tostring(sf_at(S, -1), &l);
    free(msg);
    msg = (char *)malloc((m != NULL ? l : 0) + 1);
    if (msg == NULL) {
        *len = 17;
        return "not enough memory";
    }
    memcpy(msg, m != NULL ? m : "", m != NULL ? l : 0);
    msg[m != NULL ? l : 0] = 0;
    *len = m != NULL ? l : 0;
    return msg;
}

/* ---------------------------------------------------------------- shift (규격.md 5.2)

   obj.shift(steps [, loops]): steps is a dict (one step) or a list of dicts, each {time = secs, x, y, rot,
   alpha, scale (both scaleX and scaleY, as setScale), scaleX, scaleY, onEnd}. A step takes the object from where it is when the step starts to the
   values it names in time seconds, a frame at a time in the movement step (frame start), its last frame
   putting the values themselves. loops: rounds of all the steps (1, an integer, or math.HUGE).

   Everything is checked when shift() is called, and copied, so a wrong key is an error at that line. A step
   reads its start values on its first frame (not when the one before it ended), so what an onEnd did is
   where the next step starts; it also sets the changes a second of its values to 0. Its values are put
   after the changes a second, so a setDx made during the step counts only after it.

   onEnd(obj, round) of a step that ended is called later in the same frame, before the timers (Sofia code
   does not run in the movement step): the object goes into endings, which has room for one each
   (nshifts), and leaves it when its shift is dropped (stopShift, a new shift, remove). A shift whose last
   round ended is dropped there too. The onEnd functions are kept by references until the shift is
   dropped. */

enum { F_X, F_Y, F_ROT, F_ALPHA, F_SX, F_SY, NFIELD };
static const char *const FIELD[NFIELD] = {"x", "y", "rot", "alpha", "scaleX", "scaleY"};

typedef struct Step {
    double secs;
    double to[NFIELD];
    unsigned has;                       /* a bit for each value it names (1 << F_X ...: the moving bits) */
    int endref;                         /* onEnd's reference; 0 none */
    sf_Value fn;                        /* (while shift() checks: onEnd, or nil) */
} Step;

struct Shift {
    Step *steps;
    size_t nsteps, k;                   /* the step that runs */
    double loops, round;                /* rounds to make (an integer, or inf), the one that runs (from 1) */
    double n, i;                        /* the step's frames, frames made (0: it starts on its next frame) */
    double carry;                       /* frames the steps so far took over their time (0 to 1) */
    double from[NFIELD];
    int ready;                          /* every reference taken (until then it does not run) */
    int paused, done;
};

enum { E_SHIFT, E_WAVE, E_SPRITE };

typedef struct Ending {
    Dobj *d;                            /* NULL: its shift (wave, play) was dropped since */
    int what;                           /* E_SHIFT a step, E_WAVE a wave's last round, E_SPRITE a play's */
    size_t k;                           /* the step that ended */
    double round;
} Ending;

static Ending *endings;                 /* the steps (waves, plays) that ended in this frame's movement step */
static int nendings, capendings;
static int nshifts;                     /* objects with a shift: endings has room for one each */
static int nwaves;                      /* and with a wave */
static int nanims;                      /* and Sprites with a play */

static double *field(Dobj *d, int f) {
    double *const p[NFIELD] = {&d->x, &d->y, &d->rot, &d->alpha, &d->sx, &d->sy};
    return p[f];
}

static double *change(Dobj *d, int f) {
    double *const p[NFIELD] = {&d->dx, &d->dy, &d->drot, &d->dalpha, &d->dsx, &d->dsy};
    return p[f];
}

static void shift_drop(Dobj *d) {
    /* d's shift ends without its onEnd: off endings, its references let go (after the phase, during one) */
    Shift *s = d->shift;
    size_t k;
    int j;
    if (s == NULL)
        return;
    d->shift = NULL;
    d->shiftgen++;
    nshifts--;
    for (j = 0; j < nendings; j++)
        if (endings[j].d == d && endings[j].what == E_SHIFT)
            endings[j].d = NULL;
    for (k = 0; k < s->nsteps; k++)
        if (s->steps[k].endref > 0)
            let_go(s->steps[k].endref);
    free(s->steps);
    free(s);
}

static int key_is(const char *key, size_t klen, const char *name) {
    return klen == strlen(name) && memcmp(key, name, klen) == 0;
}

static void read_step(sf_Call *c, const char *kind, const char *fn, sf_Value v, size_t idx, int list, Step *st) {
    /* one step (of shift, or wave's dict: fn) checked into st; errors name the step (in a list) and the key */
    char pre[64], at[40], of[40], got[48];
    size_t i = 0, klen;
    const char *key;
    sf_Value val;
    int timed = 0, scaled = 0;
    snprintf(pre, sizeof pre, "argument 1 of %s.%s", kind, fn);
    snprintf(at, sizeof at, list ? ": step %lu" : "", (unsigned long)idx);
    snprintf(of, sizeof of, list ? " of step %lu" : "", (unsigned long)idx);
    if (sf_type(v) != SF_TYPE_DICT) {
        got_text(v, got, sizeof got);
        sf_error(c, "%s%s must be a dict (got %s)", pre, at, got);
    }
    memset(st, 0, sizeof *st);
    st->fn = sf_nilvalue();
    while (sf_nextkey(v, &i, &key, &klen, &val)) {
        int f = -1, k, both = key_is(key, klen, "scale");      /* scale: scaleX and scaleY (setScale) */
        for (k = 0; k < NFIELD; k++)
            if (key_is(key, klen, FIELD[k]))
                f = k;
        if (both)
            f = F_SX;
        got_text(val, got, sizeof got);
        if (key_is(key, klen, "onEnd")) {
            if (sf_type(val) != SF_TYPE_FUNC)
                sf_error(c, "%s: onEnd%s must be a func (got %s)", pre, of, got);
            st->fn = val;
            continue;
        }
        if (f < 0 && !key_is(key, klen, "time"))
            sf_error(c, "%s%s has an unknown key '%.*s' (the keys are time, x, y, rot, alpha, scale, scaleX, "
                        "scaleY, onEnd)", pre, at, klen > 24 ? 24 : (int)klen, key);
        if (both ? (st->has & (1u << F_SX | 1u << F_SY)) != 0 : (f == F_SX || f == F_SY) && scaled)
            sf_error(c, "%s: scale%s goes with neither scaleX nor scaleY (scale is both)", pre, of);
        if (sf_type(val) != SF_TYPE_NUM)
            sf_error(c, "%s: %s%s must be a num (got %s)", pre, key, of, got);
        if (f < 0) {
            st->secs = sf_tonumber(val);
            if (!(st->secs > 0 && st->secs < HUGE_VAL))
                sf_error(c, "%s: time%s must be more than 0 and less than math.HUGE (got %s)", pre, of, got);
            timed = 1;
        } else {
            double x = sf_tonumber(val);
            if (f == F_ALPHA && !(x >= 0 && x <= 1))
                sf_error(c, "%s: alpha%s must be from 0 to 1 (got %s)", pre, of, got);
            if (!(x > -HUGE_VAL && x < HUGE_VAL))
                sf_error(c, "%s: %s%s must not be nan or math.HUGE (got %s)", pre, key, of, got);
            st->to[f] = x;
            st->has |= 1u << f;
            if (both) {
                st->to[F_SY] = x;
                st->has |= 1u << F_SY;
                scaled = 1;
            }
        }
    }
    if (!timed)
        sf_error(c, "%s%s needs time (seconds)", pre, at);
}

static int end_room(int more) {
    if (nshifts + nwaves + nanims + more > capendings) {
        int cap = capendings ? capendings : 16;
        Ending *bigger;
        while (cap < nshifts + nwaves + nanims + more)
            cap *= 2;
        bigger = (Ending *)realloc(endings, (size_t)cap * sizeof(Ending));
        if (bigger == NULL)
            return 0;
        endings = bigger;
        capendings = cap;
    }
    return 1;
}

static void m_shift(sf_Call *c) {
    /* obj.shift(steps [, loops]): replaces the shift that runs; a removed object's: checked, nothing starts */
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    sf_Value a = sf_arg(c, 0);
    double loops = count_of(c, 1);
    int list = sf_type(a) == SF_TYPE_LIST, nend = 0;
    size_t n, k;
    Step *tmp, *steps;
    Shift *s;
    if (!list && sf_type(a) != SF_TYPE_DICT)
        sf_argerror(c, 0, "must be a dict (a step) or a list of dicts (steps)");
    n = list ? sf_listlen(a) : 1;
    if (n == 0)
        sf_argerror(c, 0, "must not be an empty list");
    tmp = (Step *)sf_buffer(c, n * sizeof(Step));  /* (the VM frees it, on an error too) */
    for (k = 0; k < n; k++) {
        read_step(c, name_of(d), "shift", list ? sf_listget(a, k) : a, k, list,
                  &tmp[k]);
        nend += sf_type(tmp[k].fn) == SF_TYPE_FUNC;
        if (d->body != NULL && d->body->kind != 1 && (tmp[k].has & (1u << F_X | 1u << F_Y | 1u << F_ROT)))
            sf_error(c, "%s.shift of x, y or rot on a %s body, which the physics moves (setDx ..., or a kinematic "
                        "body)", name_of(d), KINDNAME[d->body->kind]);
    }
    if (d->ref <= 0) {
        ret_self(c);
        return;
    }
    state = S;
    shift_drop(d);
    s = (Shift *)calloc(1, sizeof(Shift));
    steps = (Step *)malloc(n * sizeof(Step));
    if (s == NULL || steps == NULL || !room_for(nend) || !end_room(1)) {
        free(s);
        free(steps);
        sf_error(c, "not enough memory");
    }
    memcpy(steps, tmp, n * sizeof(Step));
    for (k = 0; k < n; k++)
        steps[k].endref = 0;
    s->steps = steps;
    s->nsteps = n;
    s->loops = loops;
    s->round = 1;
    d->shift = s;                               /* not ready yet: a reference that runs out of memory leaves */
    nshifts++;                                  /* at once, and dropping the shift lets go of those taken */
    for (k = 0; k < n; k++)
        if (sf_type(steps[k].fn) == SF_TYPE_FUNC) {
            int ref = sf_ref(S, steps[k].fn);
            if (ref == 0)
                sf_error(c, "not enough memory");
            nheld++;
            steps[k].endref = ref;
        }
    s->ready = 1;
    ret_self(c);
}

static void m_stopShift(sf_Call *c) {
    state = sf_state(c);
    shift_drop(me(c));
    ret_self(c);
}

static void m_pauseShift(sf_Call *c) {
    if (me(c)->shift != NULL)
        me(c)->shift->paused = 1;
    ret_self(c);
}

static void m_resumeShift(sf_Call *c) {
    if (me(c)->shift != NULL)
        me(c)->shift->paused = 0;
    ret_self(c);
}

static int shifting(const Dobj *d) {
    return d->shift != NULL && d->shift->ready && !d->shift->paused && !d->shift->done;
}

static void shift_start(Dobj *d) {
    /* before the changes a second: a step on its first frame reads where the object is and stops the changes
       of its values. Its frames: up to the first frame whose time is the time of the steps so far or more, as
       a timer's (the part of a frame a step took over its time is taken from the next: 0.25 s at 30 fps is 8
       frames, then 7). A step shorter than a frame takes one, and nothing piles up */
    Shift *s = d->shift;
    const Step *st = &s->steps[s->k];
    double due = st->secs * px.fps, need = due - s->carry;
    int f;
    if (need <= due * 1e-9) {
        s->n = 1;
        s->carry = 0;
    } else {
        s->n = ceil(need - due * 1e-9);         /* (a hair under counts, as the timers': 1/60 s at 60 fps) */
        s->carry = s->n - need;
        if (s->carry < 0 || s->carry >= 1)
            s->carry = 0;
    }
    for (f = 0; f < NFIELD; f++)
        if (st->has & (1u << f)) {
            s->from[f] = *field(d, f);
            *change(d, f) = 0;
            d->moving &= ~(1u << f);
        }
}

static void shift_step(Dobj *d) {
    /* after the changes a second: the step's values for this frame; at its end, the next step (from the next
       frame) and the ending for its onEnd */
    Shift *s = d->shift;
    const Step *st = &s->steps[s->k];
    int f;
    s->i += 1;
    for (f = 0; f < NFIELD; f++)
        if (st->has & (1u << f))
            *field(d, f) = s->i >= s->n ? st->to[f] : s->from[f] + (st->to[f] - s->from[f]) * (s->i / s->n);
    if (s->i >= s->n) {
        Ending e;
        e.d = d;
        e.what = E_SHIFT;
        e.k = s->k;
        e.round = s->round;
        s->i = 0;
        if (s->k + 1 < s->nsteps)
            s->k++;
        else if (s->round < s->loops) {
            s->k = 0;
            s->round += 1;
        } else
            s->done = 1;
        if (st->endref > 0 || s->done)
            endings[nendings++] = e;            /* (room: one for each shift) */
    }
}

/* ---------------------------------------------------------------- the effects (규격.md 5.4)

   wave(dict [, loops]), flash(color, secs [, count]), blink(secs [, count]). They change how an object is
   drawn, never its values: getX() and the others give what the program put. Drawing, getGlobalXY and
   globalToLocal see them (local() and draw_list), as they see a scene a transition moves. Each goes on in
   the movement step, like a shift: a hidden scene's wait.

   wave: one round goes from the values out by the dict's amounts and back, w = (1 - cos(2 pi i / n)) / 2
   on its frame i of n (x, y, rot: added, amount * w; scaleX, scaleY, alpha: multiplied, 1 + (factor - 1) w).
   A round's frames are counted as a shift step's (the part of a frame over its time is taken from the
   next), two at least, so the far end shows once; its last frame is the values themselves. The last round
   ends it: its onEnd(obj) is called in the timers' phase, after the shift steps' of the same object.

   flash and blink: halves of secs / 2, counted the same way, one at least: on, off, on ... and it ends
   when the count-th on half does (the off half after the last would draw nothing new). On is the color
   for flash, nothing for blink. The frame it is called on shows the first on frame (the next frame's
   movement step counts it); called at the top level or in a hidden scene, the first frame it is drawn
   on does. */

struct Wave {
    Step st;                           /* time, the amounts (to[]) and factors, onEnd */
    double loops, round;                /* rounds to make (an integer, or inf), the one that runs (from 1) */
    double n, i, carry;                 /* the round's frames, frames made (0: it starts on its next frame) */
    double w;                           /* how far out it is drawn now: 0 .. 1 */
    int ready, done;
};

struct Pulse {
    uint32_t color;                     /* flash's; blink: unused */
    double secs;
    double left;                        /* halves after this one (inf: for ever) */
    double n, i, carry;                 /* the half's frames, frames made of it */
    int on;                             /* this half shows the effect */
    int wait;                           /* the next movement step does not count: the first frame is not drawn */
};

static void wave_drop(Dobj *d) {
    /* d's wave ends without its onEnd: off endings, its reference let go */
    Wave *v = d->wave;
    int j;
    if (v == NULL)
        return;
    d->wave = NULL;
    d->wavegen++;
    nwaves--;
    for (j = 0; j < nendings; j++)
        if (endings[j].d == d && endings[j].what == E_WAVE)
            endings[j].d = NULL;
    if (v->st.endref > 0)
        let_go(v->st.endref);
    free(v);
}

static void pulse_drop(Pulse **p) {
    free(*p);
    *p = NULL;
}

static double frames_of(double due, double *carry, double least) {
    /* the frames of a part due frames long, the part of a frame the parts so far took over their time
       (carry) taken from it; least at least (and then nothing carried). As a shift step's (shift_start) */
    double need = due - *carry, n;
    if (need <= due * 1e-9) {
        n = 1;
        *carry = 0;
    } else {
        n = ceil(need - due * 1e-9);            /* (a hair under counts, as the timers': 1/60 s at 60 fps) */
        *carry = n - need;
        if (*carry < 0 || *carry >= 1)
            *carry = 0;
    }
    if (n < least) {
        n = least;
        *carry = 0;
    }
    return n;
}

static void m_wave(sf_Call *c) {
    /* obj.wave(dict [, loops]): replaces the wave that runs; a removed object's: checked, nothing starts */
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    sf_Value a = sf_arg(c, 0);
    double loops;
    Step st;
    Wave *v;
    if (sf_type(a) != SF_TYPE_DICT)
        sf_argerror(c, 0, "must be a dict");
    read_step(c, name_of(d), "wave", a, 0, 0, &st);
    loops = count_of(c, 1);
    if (d->ref <= 0) {
        ret_self(c);
        return;
    }
    state = S;
    wave_drop(d);
    v = (Wave *)calloc(1, sizeof(Wave));
    if (v == NULL || !end_room(1) || (sf_type(st.fn) == SF_TYPE_FUNC && !room_for(1))) {
        free(v);
        sf_error(c, "not enough memory");
    }
    v->st = st;
    v->st.endref = 0;
    v->loops = loops;
    v->round = 1;
    d->wave = v;                                /* not ready yet: as shift's */
    nwaves++;
    if (sf_type(st.fn) == SF_TYPE_FUNC) {
        int ref = sf_ref(S, st.fn);
        if (ref == 0)
            sf_error(c, "not enough memory");
        nheld++;
        v->st.endref = ref;
    }
    v->ready = 1;
    ret_self(c);
}

static void m_stopWave(sf_Call *c) {
    state = sf_state(c);
    wave_drop(me(c));
    ret_self(c);
}

static int waving(const Dobj *d) {
    return d->wave != NULL && d->wave->ready && !d->wave->done;
}

static void wave_step(Dobj *d) {
    /* the movement step: one frame on; at a round's end the next round, or the end (its ending) */
    Wave *v = d->wave;
    if (v->i == 0)
        v->n = frames_of(v->st.secs * px.fps, &v->carry, 2);
    v->i += 1;
    if (v->i >= v->n) {
        v->w = 0;
        v->i = 0;
        if (v->round < v->loops)
            v->round += 1;
        else {
            Ending e;
            v->done = 1;
            e.d = d;
            e.what = E_WAVE;
            e.k = 0;
            e.round = v->round;
            endings[nendings++] = e;            /* (room: one for each wave) */
        }
    } else
        v->w = (1 - cos(2 * 3.14159265358979323846 * v->i / v->n)) / 2;
}

static void pulse_start(sf_Call *c, Pulse **slot, uint32_t color, double secs, double count) {
    Dobj *d = me(c);
    Pulse *p;
    if (d->ref <= 0) {
        ret_self(c);
        return;
    }
    p = (Pulse *)calloc(1, sizeof(Pulse));
    if (p == NULL)
        sf_error(c, "not enough memory");
    pulse_drop(slot);
    p->color = color;
    p->secs = secs;
    p->left = 2 * count - 2;                    /* (count on halves, the off halves between them) */
    p->on = 1;
    p->n = frames_of(secs * px.fps / 2, &p->carry, 1);
    p->wait = px.frame == 0 || !scene_of(d)->shown;
    *slot = p;
    ret_self(c);
}

static void m_flash(sf_Call *c) {
    char where[32];
    Dobj *d = me(c);
    double secs, count;
    snprintf(where, sizeof where, "%s.flash", name_of(d));
    {
        uint32_t color = color_of(c, 0, where, 0).argb & 0xFFFFFFu;
        secs = secs_of(c, 1);
        count = count_of(c, 2);
        pulse_start(c, &d->flash, color, secs, count);
    }
}

static void m_blink(sf_Call *c) {
    double secs = secs_of(c, 0), count = count_of(c, 1);
    pulse_start(c, &me(c)->blink, 0, secs, count);
}

static void m_stopFlash(sf_Call *c) {
    pulse_drop(&me(c)->flash);
    ret_self(c);
}

static void m_stopBlink(sf_Call *c) {
    pulse_drop(&me(c)->blink);
    ret_self(c);
}

static void pulse_step(Pulse **slot) {
    /* the movement step: one frame on; the next half, or the end */
    Pulse *p = *slot;
    if (p->wait) {
        p->wait = 0;
        return;
    }
    p->i += 1;
    if (p->i < p->n)
        return;
    if (p->left <= 0) {
        pulse_drop(slot);
        return;
    }
    p->left -= 1;
    p->on = !p->on;
    p->i = 0;
    p->n = frames_of(p->secs * px.fps / 2, &p->carry, 1);
}

/* ---------------------------------------------------------------- Sprite (규격.md 6.10)

   Sprite(sheet) shows frame 0 of an ImageSheet. It holds the sheet's picture and copies its frames (not the
   sheet: a sheet no variable holds goes, the Sprite draws on). play(seq [, loops]) shows seq.frames, a round
   in seq.time seconds, counted as a shift is: by the movement steps from the next one on (not while paused,
   nor while its scene is hidden), frame p = floor(t n / (time fps) + 1e-9) of the n, so 60 and 30 fps show
   the same frame at the same time. The last round's end shows the last of them; its onEnd(obj) is called in
   the timers' phase (after the object's shift and wave). stop, setFrame, a new play and remove drop it */

static int animating(const Dobj *d) {
    return d->anim != NULL && d->anim->ready && !d->anim->paused && !d->anim->done;
}

static void show_frame(Dobj *d, int f) {
    d->frame = f;
    d->rx = d->fcols > 0 ? f % d->fcols * d->w : 0;
    d->ry = d->fcols > 0 ? f / d->fcols * d->h : 0;
}

static void anim_drop(Dobj *d) {
    /* d's play ends without its onEnd: off endings, its reference let go (after the phase, during one) */
    Anim *an = d->anim;
    int j;
    if (an == NULL)
        return;
    d->anim = NULL;
    d->animgen++;
    nanims--;
    for (j = 0; j < nendings; j++)
        if (endings[j].d == d && endings[j].what == E_SPRITE)
            endings[j].d = NULL;
    if (an->endref > 0)
        let_go(an->endref);
    free(an->frames);
    free(an);
}

static double rounds_of(double t, double due, double *r) {
    /* the whole rounds in t frames, rounds of due frames, and the rest *r (0 <= *r < due), both exact while the
       rounds are below 2^53: fmod is exact, and of the integers near t / due only the right one m leaves exactly
       *r in fma(-m, due, t) (any other is off by a whole due, more than *r's rounding). Being the only one, it
       is tried first as q, nearly always the one (fma is a library call on CPUs without the instruction) */
    static const double near[5] = {0, -1, 1, -2, 2};
    double q;
    int k;
    *r = fmod(t, due);
    q = floor(t / due);
    if (!(q < 9007199254740992.0))
        return q;                               /* (beyond: as near as a double is) */
    for (k = 0; k < 5; k++) {
        double m = q + near[k];
        if (m >= 0 && fma(-m, due, t) == *r)
            return m;
    }
    return q;
}

static void anim_step(Dobj *d) {
    /* the movement step: one frame on; at the last round's end its last frame, and the ending. As the rules
       say (규격.md 6.10): frame floor(t n / due + 1e-9) mod n, the end when t / due + 1e-9 >= loops; worked from
       the whole rounds and the rest, so a tiny time or a huge t loses no digits */
    Anim *an = d->anim;
    double due = an->secs * px.fps, r, m, k;
    an->t += 1;
    if (due < HUGE_VAL)
        m = rounds_of(an->t, due, &r);
    else
        m = r = 0;                              /* (a round longer than a double: never a whole one) */
    if (an->loops < HUGE_VAL && (m >= an->loops || (m + 1 >= an->loops && r / due + 1e-9 >= 1))) {
        an->done = 1;
        show_frame(d, an->frames != NULL ? an->frames[an->n - 1] : (int)an->n - 1);
        if (an->endref > 0) {
            Ending e;
            e.d = d;
            e.what = E_SPRITE;
            e.k = 0;
            e.round = 0;
            endings[nendings++] = e;            /* (room: one for each play) */
        } else
            anim_drop(d);                       /* (no onEnd: nothing waits) */
        return;
    }
    k = floor(r * (double)an->n / due + 1e-9);         /* (r < due: 0 .. n; n is the next round's first) */
    if (!(k >= 0 && k < (double)an->n))
        k = 0;
    show_frame(d, an->frames != NULL ? an->frames[(size_t)k] : (int)k);
}

static void not_made(sf_Call *c, const Dobj *d, const char *fn) {
    if (d->magic != MAGIC)
        sf_error(c, "Sprite.%s: this Sprite is not made yet (call super.init(sheet) in init)", fn);
}

static void sp_init(sf_Call *c) {
    /* Sprite(sheet); init again: the new sheet, its frame 0, stopped */
    Dobj *d = me(c);
    sf_Value a = sf_arg(c, 0);
    const Sheet *s = sheet_of(a);
    if (s == NULL) {
        char got[48];
        got_text(a, got, sizeof got);
        sf_error(c, "argument 1 of Sprite.init must be a pixel.ImageSheet (got %s)", got);
    }
    state = sf_state(c);
    anim_drop(d);
    s->pic->refs++;
    keep_pic(d, s->pic, 0, 0, s->fw, s->fh);
    take_sheet_nmap(c, d, s);
    d->fcount = s->count;
    d->fcols = s->cols;
    show_frame(d, 0);
    start(c, K_SPRITE);
}

static void sp_play(sf_Call *c) {
    /* play(seq [, loops]): replaces the play that runs; a removed Sprite's: checked, nothing starts */
    static const char *const pre = "argument 1 of Sprite.play";
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    sf_Value a = sf_arg(c, 0), val, list = sf_nilvalue(), fn = sf_nilvalue();
    const char *key;
    size_t i = 0, klen, n, k;
    double secs = 0, loops;
    int timed = 0, *tmp = NULL, *frames = NULL;
    char got[48];
    Anim *an;
    not_made(c, d, "play");
    if (sf_type(a) != SF_TYPE_DICT)
        sf_argerror(c, 0, "must be a dict");
    while (sf_nextkey(a, &i, &key, &klen, &val)) {
        got_text(val, got, sizeof got);
        if (key_is(key, klen, "time")) {
            if (sf_type(val) != SF_TYPE_NUM)
                sf_error(c, "%s: time must be a num (got %s)", pre, got);
            secs = sf_tonumber(val);
            if (!(secs > 0 && secs < HUGE_VAL))
                sf_error(c, "%s: time must be more than 0 and less than math.HUGE (got %s)", pre, got);
            timed = 1;
        } else if (key_is(key, klen, "frames")) {
            if (sf_type(val) != SF_TYPE_LIST)
                sf_error(c, "%s: frames must be a list of frame numbers (got %s)", pre, got);
            list = val;
        } else if (key_is(key, klen, "onEnd")) {
            if (sf_type(val) != SF_TYPE_FUNC)
                sf_error(c, "%s: onEnd must be a func (got %s)", pre, got);
            fn = val;
        } else
            sf_error(c, "%s has an unknown key '%.*s' (the keys are time, frames, onEnd)", pre,
                     klen > 24 ? 24 : (int)klen, key);
    }
    if (!timed)
        sf_error(c, "%s needs time (seconds)", pre);
    n = (size_t)d->fcount;
    if (sf_type(list) == SF_TYPE_LIST) {
        n = sf_listlen(list);
        if (n == 0)
            sf_error(c, "%s: frames must not be empty", pre);
        tmp = (int *)sf_buffer(c, n * sizeof(int));     /* (the VM frees it, on an error too) */
        for (k = 0; k < n; k++) {
            sf_Value f = sf_listget(list, k);
            double x = sf_tonumber(f);
            got_text(f, got, sizeof got);
            if (sf_type(f) != SF_TYPE_NUM || !isfinite(x) || x != floor(x))
                sf_error(c, "%s: frame %lu of frames must be an integer (got %s)", pre, (unsigned long)k, got);
            if (!(x >= 0 && x < d->fcount))
                sf_error(c, "%s: frame %lu of frames is not in the sheet (0 to %d, got %s)", pre, (unsigned long)k,
                         d->fcount - 1, got);
            tmp[k] = (int)x;
        }
    }
    loops = count_of(c, 1);
    if (d->ref <= 0) {
        ret_self(c);
        return;
    }
    state = S;
    an = (Anim *)calloc(1, sizeof(Anim));
    if (tmp != NULL)
        frames = (int *)malloc(n * sizeof(int));
    if (an == NULL || (tmp != NULL && frames == NULL) || !end_room(1)
        || (sf_type(fn) == SF_TYPE_FUNC && (!room_for(1) || (an->endref = sf_ref(S, fn)) == 0))) {
        free(an);
        free(frames);
        sf_error(c, "not enough memory");       /* (the play that runs goes on) */
    }
    if (an->endref != 0)
        nheld++;
    if (tmp != NULL)
        memcpy(frames, tmp, n * sizeof(int));
    anim_drop(d);
    an->frames = frames;
    an->n = n;
    an->secs = secs;
    an->loops = loops;
    an->ready = 1;
    d->anim = an;
    nanims++;
    show_frame(d, frames != NULL ? frames[0] : 0);  /* (this frame shows the first; the next one counts) */
    ret_self(c);
}

static void sp_pause(sf_Call *c) {
    if (me(c)->anim != NULL)
        me(c)->anim->paused = 1;
    ret_self(c);
}

static void sp_resume(sf_Call *c) {
    if (me(c)->anim != NULL)
        me(c)->anim->paused = 0;                /* (the next movement step counts) */
    ret_self(c);
}

static void sp_stop(sf_Call *c) {
    state = sf_state(c);
    anim_drop(me(c));                           /* (the frame shown stays) */
    ret_self(c);
}

static void sp_setFrame(sf_Call *c) {
    Dobj *d = me(c);
    int64_t n;
    not_made(c, d, "setFrame");
    n = int_in(c, 0, 0, d->fcount - 1);
    state = sf_state(c);
    anim_drop(d);
    show_frame(d, (int)n);
    ret_self(c);
}

static void sp_getFrame(sf_Call *c) { sf_retnum(c, me(c)->frame); }

static void sp_isPlaying(sf_Call *c) {
    const Dobj *d = me(c);
    sf_retbool(c, d->anim != NULL && !d->anim->done);   /* (paused: true) */
}

static const sf_Reg SPRITE[] = {SF_FUNC("init", sp_init, "a"), SF_FUNC("play", sp_play, "a|n"),
                                SF_FUNC("pause", sp_pause, ""), SF_FUNC("resume", sp_resume, ""),
                                SF_FUNC("stop", sp_stop, ""), SF_FUNC("setFrame", sp_setFrame, "i"),
                                SF_FUNC("getFrame", sp_getFrame, ""), SF_FUNC("isPlaying", sp_isPlaying, ""),
                                SF_FUNC("getWidth", bm_getWidth, ""), SF_FUNC("getHeight", bm_getHeight, ""),
                                ANCHOR, HIT, COMMON, SF_END};

static const char *call_end(sf_State *S, Dobj *d, int fref, int nargs, double round, int *stop, size_t *len) {
    /* an onEnd: onEnd(obj, round) (shift), onEnd(obj) (wave, Sprite.play) */
    const char *err = NULL;
    cur = scene_of(d);                          /* (objects it makes go into its object's scene) */
    if (sf_push(S, sf_getref(S, fref)) != SF_OK || sf_push(S, sf_getref(S, d->ref)) != SF_OK
        || (nargs == 2 && sf_pushnum(S, round) != SF_OK)) {
        *len = 17;
        err = "not enough memory";
    } else if (sf_pcall(S, nargs) != SF_OK)
        err = keep_error(S, len);
    else
        *stop = sf_type(sf_at(S, -1)) == SF_TYPE_BOOL && sf_istrue(sf_at(S, -1));
    sf_settop(S, 0);
    cur = active;
    return err;
}

static const char *shift_endings(sf_State *S, size_t *len) {
    /* the onEnd of each step, wave and play that ended this frame, in drawing order (an object's shift, then
       its wave, then its play); a finished one is dropped then. In the timers' phase: references let go
       during it wait for its end */
    int j;
    const char *err = NULL;
    for (j = 0; j < nendings && err == NULL; j++) {
        Ending e = endings[j];
        unsigned gen;
        int stop = 0;
        if (e.d == NULL || e.d->ref <= 0)
            continue;
        if (e.what == E_SPRITE) {
            Anim *an = e.d->anim;
            if (an == NULL)
                continue;
            gen = e.d->animgen;
            if (an->endref > 0)
                err = call_end(S, e.d, an->endref, 1, 0, &stop, len);
            if (e.d->animgen == gen && e.d->anim == an)
                anim_drop(e.d);                 /* (a new play from its onEnd stays; gen first: an may be freed) */
        } else if (e.what == E_WAVE) {
            Wave *v = e.d->wave;
            if (v == NULL)
                continue;
            gen = e.d->wavegen;
            if (v->st.endref > 0)
                err = call_end(S, e.d, v->st.endref, 1, 0, &stop, len);
            if (e.d->wavegen == gen && e.d->wave == v)
                wave_drop(e.d);                 /* (its last round ended; a new wave from its onEnd stays) */
        } else {
            Shift *s = e.d->shift;
            if (s == NULL)
                continue;
            gen = e.d->shiftgen;
            if (s->steps[e.k].endref > 0)
                err = call_end(S, e.d, s->steps[e.k].endref, 2, e.round, &stop, len);
            if (e.d->shiftgen == gen && e.d->shift == s && (stop || s->done))
                shift_drop(e.d);                /* (its onEnd gave true: as stopShift; or its last step ended) */
        }
    }
    nendings = 0;
    return err;
}

static void after_phase(sf_State *S) {
    int k;
    in_phase = 0;
    for (k = 0; k < nlater; k++)
        sf_unref(S, later[k]);
    nheld -= nlater;
    nlater = 0;
}

const char *px_timers(sf_State *S, size_t *len) {
    /* the onEnd of the shift steps that ended this frame, then the timers of this frame in the order they
       were made (규격 7장) */
    int k, n = ntimers;
    const char *err = NULL;
    state = S;
    in_phase = 1;
    walking++;
    err = shift_endings(S, len);              /* (the steps that ended this frame first) */
    for (k = 0; k < n && err == NULL; k++) {
        Tmr *t = timers[k];
        if (t->ended || t->paused || t->born >= px.frame || (t->owner != NULL && !scene_of(t->owner)->shown))
            continue;                           /* (an object's in a hidden scene: it waits, 규격.md 7.3) */
        t->acc += 1;
        if (t->acc < t->due * (1 - 1e-9))
            continue;                           /* (a hair under counts: 1/60 s at 60 fps) */
        t->acc -= t->due;
        if (t->acc < 0 || t->acc >= t->due * (1 - 1e-9))
            t->acc = 0;                         /* shorter than a frame: once a frame, nothing piled up */
        t->n++;
        if (t->removes) {
            take_off(t->owner);                 /* (which ends t) */
            continue;
        }
        cur = t->owner != NULL ? scene_of(t->owner) : active;     /* (an object's timer: its scene) */
        if (sf_push(S, sf_getref(S, t->fref)) != SF_OK || sf_pushnum(S, t->n) != SF_OK) {
            *len = 17;
            err = "not enough memory";
        } else if (sf_pcall(S, 1) != SF_OK)
            err = keep_error(S, len);
        else if ((sf_type(sf_at(S, -1)) == SF_TYPE_BOOL && sf_istrue(sf_at(S, -1))) || t->n >= t->count)
            timer_end(t);                       /* its function gave true, or its last call */
        sf_settop(S, 0);
        cur = active;
    }
    walking--;
    sweep();
    after_phase(S);
    return err;
}

int px_timer_count(void) {
    int k, n = 0;
    for (k = 0; k < ntimers; k++)
        n += !timers[k]->ended;
    return n;
}

/* ---------------------------------------------------------------- scenes (규격.md 7.3)

   pixel.goto(SceneClass [, effect [, secs]]) asks for a switch; it happens in the frame's last step
   (px_scenes, after the timers). The first time, the scene is made: its class is called with no arguments,
   and the objects made meanwhile go into it. Then beforeShow of the scene coming in and beforeHide of the
   one going out; with no effect afterHide and afterShow at once, else a transition moves the two scenes in
   the movement steps of the frames after (secs), and those two are called in the last step of the frame it
   ends on. A scene not shown keeps its objects as they were: they do not move or update, and their timers
   (addTimer, removeAfter) do not count. pixel.Timer timers run whatever scene is shown.

   Where a new object goes (cur): the scene whose code makes it. A scene's init and methods, and its objects'
   update, onEnd and addTimer functions, are its code; the top level, pixel.run's function and pixel.Timer's
   functions make objects in the scene shown (active: the one coming in, from beforeShow on). */

#define SMAGIC 0x50585343u              /* a scene whose init ran */

typedef struct SceneData {
    uint32_t magic;
    Stage *stage;
} SceneData;

enum { FX_NONE, FX_FADE, FX_SLIDE_LEFT, FX_SLIDE_RIGHT, FX_ROTATE_LEFT, FX_ROTATE_RIGHT };
static const char *const EFFECT[] = {"", "fade", "slideLeft", "slideRight", "rotateLeft", "rotateRight"};

static Stage *making;                   /* the scene px_scenes is making: its init takes it */
static int want;                        /* this frame's pixel.goto: its class's reference (0: none) */
static int want_fx;
static double want_secs;

static struct {
    Stage *in, *out;
    int fx, running, ended;             /* ended: its last frame was moved, the two calls wait */
    double i, n;                        /* frames gone, frames it takes */
} tr;

static void scene_init(sf_Call *c) {
    SceneData *s = (SceneData *)sf_data(c);
    if (s->magic == SMAGIC)
        return;                                 /* (init again: it stays the scene it is) */
    if (making == NULL)
        sf_error(c, "a scene is made by pixel.goto(SceneClass), not by calling its class");
    s->stage = making;
    s->magic = SMAGIC;
    making = NULL;
}

static const sf_Reg SCENE[] = {SF_FUNC("init", scene_init, ""), SF_END};

void px_goto(sf_Call *c) {
    /* pixel.goto(SceneClass [, effect [, secs]]): the switch waits for the frame's last step, and the last
       call of a frame counts. Checked here; whether the class is a scene's, when it is made */
    sf_State *S = sf_state(c);
    int fx = FX_NONE, ref;
    double secs = 0.3;
    if (!sf_isnil(c, 1)) {
        const char *e = sf_str(c, 1);
        size_t n = sf_strlen(c, 1);
        for (fx = FX_FADE; fx <= FX_ROTATE_RIGHT; fx++)
            if (strlen(EFFECT[fx]) == n && memcmp(EFFECT[fx], e, n) == 0)
                break;
        if (fx > FX_ROTATE_RIGHT) {
            char got[48];
            got_text(sf_arg(c, 1), got, sizeof got);
            sf_error(c, "argument 2 of pixel.goto must be an effect: 'fade', 'slideLeft', 'slideRight', "
                        "'rotateLeft', 'rotateRight' or nil (got %s)", got);
        }
    }
    if (!sf_isnil(c, 2))
        secs = secs_of(c, 2);
    ref = sf_ref(S, sf_arg(c, 0));
    if (ref == 0)
        sf_error(c, "not enough memory");
    if (want != 0)
        sf_unref(S, want);
    want = ref;
    want_fx = fx;
    want_secs = secs;
}

static void tr_put(double p) {
    /* the two scenes at p of the transition (0 its start, 1 its end), as luasopia's */
    Stage *in = tr.in, *out = tr.out;
    double w = px.w, q = 1 - p;
    in->x = in->rot = out->x = out->rot = 0;
    in->alpha = out->alpha = 1;
    switch (tr.fx) {
    case FX_FADE: in->alpha = p; out->alpha = q; break;
    case FX_SLIDE_LEFT: in->x = -w * q; out->x = w * p; break;      /* in from the left */
    case FX_SLIDE_RIGHT: in->x = w * q; out->x = -w * p; break;     /* in from the right */
    case FX_ROTATE_LEFT: in->rot = 90 * q; out->rot = -90 * p; break;
    case FX_ROTATE_RIGHT: in->rot = -90 * q; out->rot = 90 * p; break;
    }
}

static void tr_frame(void) {
    /* the movement step: one frame of a transition */
    if (!tr.running || tr.ended)
        return;
    tr.i += 1;
    if (tr.i >= tr.n) {
        tr_put(1);
        tr.ended = 1;
    } else
        tr_put(tr.i / tr.n);
}

static const char *hook(sf_State *S, Stage *s, const char *name, int withdt, size_t *len) {
    /* a scene's method (beforeShow …, update), when its class has one: objects made in it go into it */
    sf_Value obj;
    const char *err = NULL;
    if (s->sref == 0)
        return NULL;
    obj = sf_getref(S, s->sref);
    if (sf_member(S, obj, name) != SF_MSOFIA)
        return NULL;
    cur = s;
    if (sf_push(S, obj) != SF_OK || (withdt && sf_pushnum(S, 1.0 / px.fps) != SF_OK)) {
        *len = 17;
        err = "not enough memory";
    } else if (sf_pcallmethod(S, name, withdt) != SF_OK)
        err = keep_error(S, len);
    sf_settop(S, 0);
    cur = active;
    return err;
}

static const char *tr_finish(sf_State *S, size_t *len) {
    /* the end of a switch: the scene that went is hidden (afterHide), the one that came is in place
       (afterShow) */
    Stage *in = tr.in, *out = tr.out;
    const char *err;
    tr.running = tr.ended = 0;
    in->x = in->rot = out->x = out->rot = 0;
    in->alpha = out->alpha = 1;
    out->shown = 0;
    err = hook(S, out, "afterHide", 0, len);
    return err != NULL ? err : hook(S, in, "afterShow", 0, len);
}

static const char *not_scene(sf_State *S, int ref, sf_Value obj, size_t *len) {
    /* what the class given to pixel.goto made is no scene: which mistake, with the class's name (the
       switch runs in the frame's last step, so the message has no line of its own) */
    static char msg[200];
    const char *name = NULL;
    size_t n = 0;
    int scene = 0;
    sf_settop(S, 0);
    if (sf_push(S, obj) != SF_OK || sf_pushhost(S, "isObj") != SF_OK || sf_push(S, obj) != SF_OK
        || sf_pushhost(S, "pixel.Scene") != SF_OK || sf_pcall(S, 2) != SF_OK)
        scene = 0;
    else
        scene = sf_istrue(sf_at(S, -1));
    if (sf_pushhost(S, "toStr") == SF_OK && sf_push(S, sf_getref(S, ref)) == SF_OK && sf_pcall(S, 1) == SF_OK)
        name = sf_tostring(sf_at(S, -1), &n);
    if (name != NULL && n > 6 && memcmp(name, "class ", 6) == 0) {
        name += 6;
        n -= 6;
    } else {
        name = "the class";
        n = 9;
    }
    if (n > 60)
        n = 60;
    if (scene)
        snprintf(msg, sizeof msg, "pixel.goto(%.*s): %.*s.init must call super.init()", (int)n, name, (int)n, name);
    else
        snprintf(msg, sizeof msg, "pixel.goto(%.*s): %.*s is no scene; a scene class inherits pixel.Scene",
                 (int)n, name, (int)n, name);
    *len = strlen(msg);
    return msg;
}

static const char *make_scene(sf_State *S, int ref, Stage **made, size_t *len) {
    /* the scene of a class (ref, which it keeps): the class called with the new objects going into it */
    Stage *s;
    const char *err = NULL;
    if (nstages == capstages) {
        int cap = capstages ? capstages * 2 : 8;
        Stage **more = (Stage **)realloc(stages, (size_t)cap * sizeof(Stage *));
        if (more == NULL) {
            sf_unref(S, ref);
            *len = 17;
            return "not enough memory";
        }
        stages = more;
        capstages = cap;
    }
    s = (Stage *)calloc(1, sizeof(Stage));
    if (s == NULL) {
        sf_unref(S, ref);
        *len = 17;
        return "not enough memory";
    }
    s->alpha = 1;
    s->cref = ref;
    stages[nstages++] = s;
    making = cur = s;
    if (sf_push(S, sf_getref(S, ref)) != SF_OK) {
        *len = 17;
        err = "not enough memory";
    } else if (sf_pcall(S, 0) != SF_OK)
        err = keep_error(S, len);
    else {
        sf_Value v = sf_at(S, -1);
        const SceneData *sd = sf_type(v) == SF_TYPE_OBJ ? (const SceneData *)sf_objdata(v) : NULL;
        if (sd == NULL || sd->magic != SMAGIC || sd->stage != s)
            err = not_scene(S, ref, v, len);
        else if ((s->sref = sf_ref(S, v)) == 0) {
            *len = 17;
            err = "not enough memory";
        }
    }
    sf_settop(S, 0);
    making = NULL;
    cur = active;
    *made = s;
    return err;
}

static double tr_frames(double secs) {
    /* the frames of secs, as a shift step's: a hair under counts (1/60 s at 60 fps is 1), at least 1 */
    double due = secs * px.fps, n = ceil(due - due * 1e-9);
    return n < 1 ? 1 : n;
}

const char *px_scenes(sf_State *S, size_t *len) {
    /* the frame's last step (규격.md 7장): a transition that ended, then this frame's pixel.goto. A goto made
       here (in a scene's init or methods) waits for the next frame */
    int ref = want, fx = want_fx, k;
    double secs = want_secs;
    Stage *in = NULL;
    const char *err = NULL;
    state = S;
    want = 0;
    if (tr.ended)
        err = tr_finish(S, len);
    if (ref == 0 || err != NULL) {
        if (ref != 0)
            sf_unref(S, ref);
        return err;
    }
    for (k = 1; k < nstages + 1 && in == NULL; k++)
        if (sf_getref(S, stage_at(k)->cref) == sf_getref(S, ref))
            in = stage_at(k);
    if (in != NULL && in == active) {           /* the scene shown, or coming in: nothing */
        sf_unref(S, ref);
        return NULL;
    }
    if (tr.running && (err = tr_finish(S, len)) != NULL) {     /* one that runs ends at once */
        sf_unref(S, ref);
        return err;
    }
    if (in != NULL)
        sf_unref(S, ref);
    else if ((err = make_scene(S, ref, &in, len)) != NULL)
        return err;
    tr.in = in;
    tr.out = active;
    tr.fx = fx;
    in->shown = 1;
    in->x = in->rot = 0;
    in->alpha = 1;
    active = cur = in;
    if ((err = hook(S, in, "beforeShow", 0, len)) != NULL || (err = hook(S, tr.out, "beforeHide", 0, len)) != NULL)
        return err;
    if (tr.fx == FX_NONE)
        return tr_finish(S, len);
    tr.n = tr_frames(secs);
    tr.i = 0;
    tr.running = 1;
    tr.ended = 0;
    tr_put(0);
    return NULL;
}

/* ---------------------------------------------------------------- Stage 3: normal maps, materials & lights */

static const int SHININESS_TIERS[6] = {4, 8, 16, 32, 64, 128};

static uint8_t shininess_to_tier(double s) {
    int k, best = 0;
    double bd = fabs(s - SHININESS_TIERS[0]);
    for (k = 1; k < 6; k++) {
        double d = fabs(s - SHININESS_TIERS[k]);
        if (d < bd) {
            bd = d;
            best = k;
        }
    }
    return (uint8_t)best;
}

static void m_setNormalMap(sf_Call *c) {
    Dobj *d = me(c);
    sf_Value a = sf_arg(c, 0);
    sf_State *S = sf_state(c);
    if (sf_type(a) == SF_TYPE_NIL) {
        if (d->lit != NULL) {
            drop_nmap(S, d->lit);
            if (d->lit->norm_mode == PXL_NORM_MAP)
                d->lit->norm_mode = PXL_NORM_NONE;
        }
        ret_self(c);
        return;
    }
    {
        const NmapObj *o = nmap_of(a);
        PxLitExt *e;
        int ref;
        if (o == NULL || o->nm == NULL) {
            char got[48];
            got_text(a, got, sizeof got);
            sf_error(c, "argument 1 of %s.setNormalMap must be a pixel.NormalMap or nil (got %s)", name_of(d), got);
        }
        /* a picture's map covers its frame, or the whole sheet / atlas it is cut from (sample_normal); any other
           size would only ever read flat normals */
        if ((d->kind == K_IMAGE || d->kind == K_SPRITE) && d->pic != NULL
            && !(o->nm->w == d->w && o->nm->h == d->h) && !(o->nm->w == d->pic->w && o->nm->h == d->pic->h)) {
            if (d->w == d->pic->w && d->h == d->pic->h)
                sf_error(c, "argument 1 of %s.setNormalMap must be the picture's size, %d x %d points (got %d x %d)",
                         name_of(d), d->w, d->h, o->nm->w, o->nm->h);
            sf_error(c, "argument 1 of %s.setNormalMap must be the frame's size, %d x %d points, or the whole "
                        "picture's, %d x %d (got %d x %d)",
                     name_of(d), d->w, d->h, d->pic->w, d->pic->h, o->nm->w, o->nm->h);
        }
        e = lit_ext(c, d);
        ref = sf_ref(S, a);
        if (ref == 0)
            sf_error(c, "not enough memory");
        drop_nmap(S, e);
        nmap_drop(e->bevel_cache);
        e->bevel_cache = NULL;
        o->nm->refs++;
        e->nmap = o->nm;
        e->nmap_ref = ref;
        e->norm_mode = PXL_NORM_MAP;
    }
    ret_self(c);
}

static void m_getNormalMap(sf_Call *c) {
    Dobj *d = me(c);
    if (d->lit != NULL && d->lit->norm_mode == PXL_NORM_MAP && d->lit->nmap_ref != 0)
        sf_ret(c, sf_getref(sf_state(c), d->lit->nmap_ref));
    else
        sf_retnil(c);
}

static void m_setDome(sf_Call *c) {
    Dobj *d = me(c);
    double s = finite_num_opt(c, 0, 1.0);
    PxLitExt *e;
    if (!(s > 0.0 && s <= 16.0))
        sf_argerror(c, 0, "must be more than 0 and at most 16");
    e = lit_ext(c, d);
    drop_nmap(sf_state(c), e);                  /* (one normal source at a time: the map and cache go) */
    nmap_drop(e->bevel_cache);
    e->bevel_cache = NULL;
    e->norm_mode = PXL_NORM_DOME;
    e->norm_strength = s;
    ret_self(c);
}

static void m_setBevel(sf_Call *c) {
    Dobj *d = me(c);
    double depth = sf_num(c, 0);
    double s = finite_num_opt(c, 1, 1.0);
    PxLitExt *e;
    if (!(isfinite(depth) && depth > 0.0 && depth <= 256.0))
        sf_argerror(c, 0, "must be more than 0 and at most 256");
    if (!(s > 0.0 && s <= 16.0))
        sf_argerror(c, 1, "must be more than 0 and at most 16");
    e = lit_ext(c, d);
    drop_nmap(sf_state(c), e);                  /* (one normal source at a time: a map goes) */
    if (e->bevel_cache != NULL && (e->bevel_depth != depth || e->norm_strength != s)) {
        nmap_drop(e->bevel_cache);
        e->bevel_cache = NULL;
    }
    e->norm_mode = PXL_NORM_BEVEL;
    e->bevel_depth = depth;
    e->norm_strength = s;
    ret_self(c);
}

static void m_clearNormal(sf_Call *c) {
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    if (d->lit != NULL) {
        drop_nmap(S, d->lit);
        nmap_drop(d->lit->bevel_cache);
        d->lit->bevel_cache = NULL;
        d->lit->norm_mode = PXL_NORM_NONE;
    }
    ret_self(c);
}

static void m_setSpecular(sf_Call *c) {
    Dobj *d = me(c);
    double strength = sf_num(c, 0);
    double shininess = finite_num_opt(c, 1, 16.0);
    PxLitExt *e;
    int s8;
    if (!(isfinite(strength) && strength >= 0.0 && strength <= 2.0))
        sf_argerror(c, 0, "must be from 0 to 2");
    if (!(shininess >= 1.0 && shininess <= 256.0))
        sf_argerror(c, 1, "must be from 1 to 256");
    e = lit_ext(c, d);
    s8 = (int)floor(strength * 128.0 + 0.5);
    if (s8 > 255) s8 = 255;
    e->spec_str = (uint8_t)s8;
    e->spec_tier = shininess_to_tier(shininess);
    ret_self(c);
}

static void m_getSpecular(sf_Call *c) {
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    double str = d->lit != NULL ? (double)d->lit->spec_str / 128.0 : 0.0;
    int sh = d->lit != NULL ? SHININESS_TIERS[d->lit->spec_tier < 6 ? d->lit->spec_tier : 2] : 16;
    sf_pushdict(S);
    sf_pushnum(S, str);
    sf_setkey(S, "strength");
    sf_pushnum(S, (double)sh);
    sf_setkey(S, "shininess");
    sf_ret(c, sf_at(S, -1));
}

static void m_setEmissive(sf_Call *c) {
    Dobj *d = me(c);
    double v = sf_num(c, 0);
    PxLitExt *e;
    if (!(isfinite(v) && v >= 0.0 && v <= 1.0))
        sf_argerror(c, 0, "must be from 0 to 1");
    e = lit_ext(c, d);
    e->emissive = (uint8_t)floor(v * 255.0 + 0.5);
    ret_self(c);
}

static void m_getEmissive(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? (double)d->lit->emissive / 255.0 : 0.0);
}

/* Lights: PointLight, SpotLight, DirLight (Display subclasses, K_LIGHT) */

static uint8_t parse_falloff_val(sf_Call *c, sf_Value v, const char *where) {
    if (sf_type(v) == SF_TYPE_STR) {
        const char *s = sf_tostring(v, NULL);
        if (strcmp(s, "linear") == 0) return 1;
        if (strcmp(s, "quad") == 0) return 2;
        if (strcmp(s, "cubic") == 0) return 3;
        sf_error(c, "%s: falloff must be 'linear', 'quad', 'cubic' or 1..3 (got '%s')", where, s);
    }
    if (sf_type(v) == SF_TYPE_NUM) {
        double n = sf_tonumber(v);
        if (n == 1.0 || n == 2.0 || n == 3.0)
            return (uint8_t)n;
    }
    sf_error(c, "%s: falloff must be 'linear', 'quad', 'cubic' or 1..3", where);
    return 2;
}

static void apply_light_opts(sf_Call *c, PxLitExt *e, sf_Value dict, const char *where) {
    /* into e, a copy the caller keeps only when every option was right (an error leaves the light as it was) */
    size_t it = 0, klen;
    const char *key;
    sf_Value val;
    if (sf_type(dict) != SF_TYPE_DICT)
        sf_error(c, "%s must be a dict", where);
    while (sf_nextkey(dict, &it, &key, &klen, &val)) {
        if (klen == 5 && memcmp(key, "color", 5) == 0) {
            uint32_t argb;
            if (!parse_color(val, &argb))
                sf_error(c, "%s: color must be a color", where);
            e->light_color = argb & 0xFFFFFFu;
        } else if (klen == 9 && memcmp(key, "intensity", 9) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= 64.0))
                sf_error(c, "%s: intensity must be from 0 to 64", where);
            e->intensity = v;
        } else if (klen == 6 && memcmp(key, "height", 6) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= 10000.0))
                sf_error(c, "%s: height must be from 0 to 10000", where);
            e->height = v;
        } else if (klen == 7 && memcmp(key, "falloff", 7) == 0) {
            e->falloff = parse_falloff_val(c, val, where);
        } else if (klen == 9 && memcmp(key, "innerCone", 9) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= 360.0))
                sf_error(c, "%s: innerCone must be from 0 to 360", where);
            e->inner_cone = v;
        } else if (klen == 9 && memcmp(key, "outerCone", 9) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 1.0 && v <= 360.0))
                sf_error(c, "%s: outerCone must be from 1 to 360", where);
            e->outer_cone = v;
        } else if (klen == 9 && memcmp(key, "elevation", 9) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 1.0 && v <= 90.0))
                sf_error(c, "%s: elevation must be from 1 to 90", where);
            e->elevation = v;
        } else if (klen == 10 && memcmp(key, "castShadow", 10) == 0) {
            if (sf_type(val) != SF_TYPE_BOOL)
                sf_error(c, "%s: castShadow must be a bool", where);
            e->cast_shadow = (uint8_t)sf_istrue(val);
        } else if (klen == 8 && memcmp(key, "softness", 8) == 0) {
            double v = sf_tonumber(val);
            double hi = e->light_kind == PXL_LIGHT_DIR ? 45.0 : 256.0;
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= hi))
                sf_error(c, "%s: softness must be from 0 to %g", where, hi);
            e->softness = v;
        } else if (klen == 4 && memcmp(key, "mask", 4) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= 4294967295.0 && floor(v) == v))
                sf_error(c, "%s: mask must be an integer from 0 to 0xffffffff", where);
            e->light_mask = (uint32_t)v;
        } else {
            sf_error(c, "%s: unknown option '%.*s'", where, (int)klen, key);
        }
    }
    if (e->inner_cone > e->outer_cone)
        e->inner_cone = e->outer_cone;
}

static void parse_light_tail(sf_Call *c, PxLitExt *e, int col_arg, const char *where) {
    if (!sf_isnil(c, col_arg)) {
        sf_Value v = sf_arg(c, col_arg);
        if (sf_type(v) == SF_TYPE_DICT) {
            apply_light_opts(c, e, v, where);
            return;
        }
        {
            uint32_t argb;
            if (!parse_color(v, &argb))
                sf_error(c, "argument %d of %s must be a color or options dict", col_arg + 1, where);
            e->light_color = argb & 0xFFFFFFu;
        }
    }
    if (!sf_isnil(c, col_arg + 1))
        apply_light_opts(c, e, sf_arg(c, col_arg + 1), where);
}

static void light_copy(const Dobj *d, PxLitExt *t) {
    /* what a light's init starts from: its settings when made again, else the defaults */
    if (d->magic == MAGIC && d->lit != NULL)
        *t = *d->lit;
    else
        lit_defaults(t);
}

static void light_keep(sf_Call *c, Dobj *d, const PxLitExt *t) {
    /* after start(): the settings checked whole (no owned pointers in a light's) */
    PxLitExt *e = lit_ext(c, d);
    *e = *t;
}

static void ptlight_init(sf_Call *c) {
    Dobj *d = me(c);
    double r = sf_num(c, 0);
    PxLitExt t;
    if (!(isfinite(r) && r >= 0.0 && r <= 10000.0))
        sf_argerror(c, 0, "must be from 0 to 10000");
    light_copy(d, &t);
    t.light_kind = PXL_LIGHT_POINT;
    t.radius = r;
    t.height = r * 0.25 > 24.0 ? r * 0.25 : 24.0;
    parse_light_tail(c, &t, 1, "PointLight.init");  /* (all checked before it is on the stage) */
    d->sub = PXL_LIGHT_POINT;
    start(c, K_LIGHT);
    light_keep(c, d, &t);
}

static void splight_init(sf_Call *c) {
    Dobj *d = me(c);
    double r = sf_num(c, 0), cone = sf_num(c, 1);
    PxLitExt t;
    if (!(isfinite(r) && r >= 0.0 && r <= 10000.0))
        sf_argerror(c, 0, "must be from 0 to 10000");
    if (!(isfinite(cone) && cone >= 1.0 && cone <= 360.0))
        sf_argerror(c, 1, "must be from 1 to 360");
    light_copy(d, &t);
    t.light_kind = PXL_LIGHT_SPOT;
    t.radius = r;
    t.height = r * 0.25 > 24.0 ? r * 0.25 : 24.0;
    t.outer_cone = cone;
    t.inner_cone = cone * 0.5;
    parse_light_tail(c, &t, 2, "SpotLight.init");
    d->sub = PXL_LIGHT_SPOT;
    start(c, K_LIGHT);
    light_keep(c, d, &t);
}

static void dirlight_init(sf_Call *c) {
    Dobj *d = me(c);
    double angle = sf_num(c, 0);
    PxLitExt t;
    if (!isfinite(angle))
        sf_argerror(c, 0, "must be a finite number");
    light_copy(d, &t);
    t.light_kind = PXL_LIGHT_DIR;
    t.elevation = 45.0;
    parse_light_tail(c, &t, 1, "DirLight.init");
    d->sub = PXL_LIGHT_DIR;
    start(c, K_LIGHT);
    d->rot = angle;
    light_keep(c, d, &t);
}

static void lt_setColor(sf_Call *c) {
    Dobj *d = me(c);
    char where[40];
    PxColor col;
    snprintf(where, sizeof where, "%s.setColor", name_of(d));
    col = color_of(c, 0, where, 0);
    lit_ext(c, d)->light_color = col.argb & 0xFFFFFFu;
    ret_self(c);
}

static void lt_getColor(sf_Call *c) {
    Dobj *d = me(c);
    uint32_t rgb = d->lit != NULL ? d->lit->light_color : 0xFFFFFFu;
    sf_retnum(c, (double)argb_to_rgba(0xFF000000u | rgb));
}

static void lt_setIntensity(sf_Call *c) {
    Dobj *d = me(c);
    double v = sf_num(c, 0);
    if (!(isfinite(v) && v >= 0.0 && v <= 64.0))
        sf_argerror(c, 0, "must be from 0 to 64");
    lit_ext(c, d)->intensity = v;
    ret_self(c);
}

static void lt_getIntensity(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? d->lit->intensity : 1.0);
}

static void lt_setRadius(sf_Call *c) {
    Dobj *d = me(c);
    double r = sf_num(c, 0);
    if (!(isfinite(r) && r >= 0.0 && r <= 10000.0))
        sf_argerror(c, 0, "must be from 0 to 10000");
    lit_ext(c, d)->radius = r;
    ret_self(c);
}

static void lt_getRadius(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? d->lit->radius : 0.0);
}

static void lt_setHeight(sf_Call *c) {
    Dobj *d = me(c);
    double h = sf_num(c, 0);
    if (!(isfinite(h) && h >= 0.0 && h <= 10000.0))
        sf_argerror(c, 0, "must be from 0 to 10000");
    lit_ext(c, d)->height = h;
    ret_self(c);
}

static void lt_getHeight(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? d->lit->height : 32.0);
}

static void lt_setFalloff(sf_Call *c) {
    Dobj *d = me(c);
    char where[40];
    snprintf(where, sizeof where, "%s.setFalloff", name_of(d));
    lit_ext(c, d)->falloff = parse_falloff_val(c, sf_arg(c, 0), where);
    ret_self(c);
}

static void lt_getFalloff(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? d->lit->falloff : 2);
}

static void lt_setCone(sf_Call *c) {
    Dobj *d = me(c);
    double inner = sf_num(c, 0), outer = sf_num(c, 1);
    PxLitExt *e;
    if (!(isfinite(inner) && inner >= 0.0 && inner <= 360.0))
        sf_argerror(c, 0, "must be from 0 to 360");
    if (!(isfinite(outer) && outer >= 1.0 && outer <= 360.0))
        sf_argerror(c, 1, "must be from 1 to 360");
    if (inner > outer)
        sf_argerror(c, 0, "must be at most outerCone");
    e = lit_ext(c, d);
    e->inner_cone = inner;
    e->outer_cone = outer;
    ret_self(c);
}

static void lt_getCone(sf_Call *c) {
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    sf_pushdict(S);
    sf_pushnum(S, d->lit != NULL ? d->lit->inner_cone : 30.0);
    sf_setkey(S, "inner");
    sf_pushnum(S, d->lit != NULL ? d->lit->outer_cone : 60.0);
    sf_setkey(S, "outer");
    sf_ret(c, sf_at(S, -1));
}

static void lt_setElevation(sf_Call *c) {
    Dobj *d = me(c);
    double v = sf_num(c, 0);
    if (!(isfinite(v) && v >= 1.0 && v <= 90.0))
        sf_argerror(c, 0, "must be from 1 to 90");
    lit_ext(c, d)->elevation = v;
    ret_self(c);
}

static void lt_getElevation(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? d->lit->elevation : 45.0);
}

static void lt_setCastShadow(sf_Call *c) {
    Dobj *d = me(c);
    lit_ext(c, d)->cast_shadow = (uint8_t)sf_bool(c, 0);
    ret_self(c);
}

static void lt_getCastShadow(sf_Call *c) {
    Dobj *d = me(c);
    sf_retbool(c, d->lit != NULL && d->lit->cast_shadow);
}

static void lt_setSoftness(sf_Call *c) {
    Dobj *d = me(c);
    double v = sf_num(c, 0);
    double hi = d->sub == PXL_LIGHT_DIR ? 45.0 : 256.0;
    if (!(isfinite(v) && v >= 0.0 && v <= hi))
        sf_argerror(c, 0, "must be from 0 to %g", hi);
    lit_ext(c, d)->softness = v;
    ret_self(c);
}

static void lt_getSoftness(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? d->lit->softness : 0.0);
}

static void lt_setLightMask(sf_Call *c) {
    Dobj *d = me(c);
    double v = sf_num(c, 0);
    if (!(isfinite(v) && v >= 0.0 && v <= 4294967295.0 && floor(v) == v))
        sf_argerror(c, 0, "must be an integer from 0 to 0xffffffff");
    lit_ext(c, d)->light_mask = (uint32_t)v;
    ret_self(c);
}

static void lt_getLightMask(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, (double)(d->lit != NULL ? d->lit->light_mask : 0xFFFFFFFFu));
}

#define LIGHT_COMMON                                                                                      \
    SF_FUNC("setColor", lt_setColor, "a"), SF_FUNC("getColor", lt_getColor, ""),                          \
    SF_FUNC("setIntensity", lt_setIntensity, "n"), SF_FUNC("getIntensity", lt_getIntensity, ""),          \
    SF_FUNC("setCastShadow", lt_setCastShadow, "b"), SF_FUNC("getCastShadow", lt_getCastShadow, ""),      \
    SF_FUNC("setSoftness", lt_setSoftness, "n"), SF_FUNC("getSoftness", lt_getSoftness, ""),              \
    SF_FUNC("setLightMask", lt_setLightMask, "n"), SF_FUNC("getLightMask", lt_getLightMask, ""),          \
    COMMON

static const sf_Reg POINTLIGHT[] = {
    SF_FUNC("init", ptlight_init, "n|ad"),
    SF_FUNC("setRadius", lt_setRadius, "n"), SF_FUNC("getRadius", lt_getRadius, ""),
    SF_FUNC("setHeight", lt_setHeight, "n"), SF_FUNC("getHeight", lt_getHeight, ""),
    SF_FUNC("setFalloff", lt_setFalloff, "a"), SF_FUNC("getFalloff", lt_getFalloff, ""),
    LIGHT_COMMON, SF_END};

static const sf_Reg SPOTLIGHT[] = {
    SF_FUNC("init", splight_init, "nn|ad"),
    SF_FUNC("setRadius", lt_setRadius, "n"), SF_FUNC("getRadius", lt_getRadius, ""),
    SF_FUNC("setHeight", lt_setHeight, "n"), SF_FUNC("getHeight", lt_getHeight, ""),
    SF_FUNC("setFalloff", lt_setFalloff, "a"), SF_FUNC("getFalloff", lt_getFalloff, ""),
    SF_FUNC("setCone", lt_setCone, "nn"), SF_FUNC("getCone", lt_getCone, ""),
    LIGHT_COMMON, SF_END};

static const sf_Reg DIRLIGHT[] = {
    SF_FUNC("init", dirlight_init, "n|ad"),
    SF_FUNC("setElevation", lt_setElevation, "n"), SF_FUNC("getElevation", lt_getElevation, ""),
    LIGHT_COMMON, SF_END};

/* Occluder: sized Display.setOccluder() & standalone pixel.Occluder (K_OCCLUDER) */

static void apply_occ_opts(sf_Call *c, PxLitExt *e, sf_Value dict, const char *where) {
    size_t it = 0, klen;
    const char *key;
    sf_Value val;
    if (sf_type(dict) != SF_TYPE_DICT)
        sf_error(c, "%s must be a dict", where);
    while (sf_nextkey(dict, &it, &key, &klen, &val)) {
        if (klen == 10 && memcmp(key, "selfShadow", 10) == 0) {
            if (sf_type(val) != SF_TYPE_BOOL)
                sf_error(c, "%s: selfShadow must be a bool", where);
            e->occ_self_shadow = (uint8_t)sf_istrue(val);
        } else if (klen == 7 && memcmp(key, "opacity", 7) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= 1.0))
                sf_error(c, "%s: opacity must be from 0 to 1", where);
            e->occ_opacity = (uint8_t)floor(v * 255.0 + 0.5);
        } else if (klen == 6 && memcmp(key, "height", 6) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= 10000.0))
                sf_error(c, "%s: height must be from 0 to 10000", where);
            e->occ_height = v;
        } else if (klen == 4 && memcmp(key, "mask", 4) == 0) {
            double v = sf_tonumber(val);
            if (sf_type(val) != SF_TYPE_NUM || !(isfinite(v) && v >= 0.0 && v <= 4294967295.0 && floor(v) == v))
                sf_error(c, "%s: mask must be an integer from 0 to 0xffffffff", where);
            e->occ_mask = (uint32_t)v;
        } else {
            sf_error(c, "%s: unknown option '%.*s'", where, (int)klen, key);
        }
    }
}

static void occ_opts_copy(PxLitExt *e, const PxLitExt *t) {
    /* the four fields apply_occ_opts sets */
    e->occ_self_shadow = t->occ_self_shadow;
    e->occ_opacity = t->occ_opacity;
    e->occ_height = t->occ_height;
    e->occ_mask = t->occ_mask;
}

static void m_setOccluder(sf_Call *c) {
    Dobj *d = me(c);
    sf_Value a = sf_arg(c, 0);
    if (sf_type(a) == SF_TYPE_NIL || (sf_type(a) == SF_TYPE_BOOL && !sf_istrue(a))) {
        if (d->lit != NULL)
            d->lit->occ_enabled = 0;
        ret_self(c);
        return;
    }
    if (sf_type(a) == SF_TYPE_BOOL) {
        lit_ext(c, d)->occ_enabled = 1;
        ret_self(c);
        return;
    }
    if (sf_type(a) == SF_TYPE_DICT) {
        char where[48];
        PxLitExt *e = lit_ext(c, d), t = *e;
        snprintf(where, sizeof where, "argument 1 of %s.setOccluder", name_of(d));
        apply_occ_opts(c, &t, a, where);        /* (all or nothing) */
        occ_opts_copy(e, &t);
        e->occ_enabled = 1;
        ret_self(c);
        return;
    }
    sf_argerror(c, 0, "must be a bool, dict, or nil");
}

static void m_getOccluder(sf_Call *c) {
    Dobj *d = me(c);
    sf_State *S = sf_state(c);
    if (d->lit == NULL || !d->lit->occ_enabled) {
        sf_retnil(c);
        return;
    }
    sf_pushdict(S);
    sf_pushbool(S, d->lit->occ_self_shadow != 0);
    sf_setkey(S, "selfShadow");
    sf_pushnum(S, (double)d->lit->occ_opacity / 255.0);
    sf_setkey(S, "opacity");
    sf_pushnum(S, d->lit->occ_height);
    sf_setkey(S, "height");
    sf_pushnum(S, (double)d->lit->occ_mask);
    sf_setkey(S, "mask");
    sf_ret(c, sf_at(S, -1));
}

static double *pending_occ_pts;         /* internal handoff for px.occludersFromGrid */
static int pending_occ_npts;

static double *parse_xy_list(sf_Call *c, sf_Value list, int is_segs, int *out_npts, const char *where) {
    /* Accepts either flat {x0, y0, x1, y1, ...} OR nested {{x0, y0}, ...} (or {{x0,y0,x1,y1},...} for segments) */
    size_t len, i;
    double *pts;
    int npts = 0;
    if (sf_type(list) != SF_TYPE_LIST)
        sf_error(c, "%s must be a list of coordinates", where);
    len = sf_listlen(list);
    if (len == 0)
        sf_error(c, "%s must not be empty", where);
    if (sf_type(sf_listget(list, 0)) == SF_TYPE_LIST) {
        size_t first_n = sf_listlen(sf_listget(list, 0));
        if (is_segs && first_n == 4) {
            if (len > PXL_MAX_SEGS)
                sf_error(c, "%s has too many segments (max %d)", where, PXL_MAX_SEGS);
            npts = (int)(len * 2);
            pts = (double *)malloc((size_t)npts * 2 * sizeof(double));
            if (pts == NULL)
                sf_error(c, "not enough memory");
            for (i = 0; i < len; i++) {
                sf_Value item = sf_listget(list, i);
                int k;
                if (sf_type(item) != SF_TYPE_LIST || sf_listlen(item) != 4) {
                    free(pts);
                    sf_error(c, "%s: entry %lld must be {x0, y0, x1, y1}", where, (long long)i);
                }
                for (k = 0; k < 4; k++) {
                    sf_Value v = sf_listget(item, (size_t)k);
                    double num = sf_tonumber(v);
                    if (sf_type(v) != SF_TYPE_NUM || !isfinite(num)) {
                        free(pts);
                        sf_error(c, "%s: coordinate must be a finite number", where);
                    }
                    pts[i * 4 + (size_t)k] = num;
                }
            }
            *out_npts = npts;
            return pts;
        }
        /* {{x, y}, ...} pairs */
        if (is_segs && (len < 2 || (len & 1) != 0))
            sf_error(c, "%s: segments needs an even number of {x, y} points (2 or more)", where);
        if (!is_segs && len < 3)
            sf_error(c, "%s: polygon needs at least 3 points", where);
        if (len > (size_t)(is_segs ? PXL_MAX_SEGS * 2 : 256))
            sf_error(c, "%s has too many points", where);
        npts = (int)len;
        pts = (double *)malloc((size_t)npts * 2 * sizeof(double));
        if (pts == NULL)
            sf_error(c, "not enough memory");
        for (i = 0; i < len; i++) {
            sf_Value item = sf_listget(list, i);
            sf_Value vx, vy;
            double dx, dy;
            if (sf_type(item) != SF_TYPE_LIST || sf_listlen(item) != 2) {
                free(pts);
                sf_error(c, "%s: entry %lld must be {x, y}", where, (long long)i);
            }
            vx = sf_listget(item, 0);
            vy = sf_listget(item, 1);
            dx = sf_tonumber(vx);
            dy = sf_tonumber(vy);
            if (sf_type(vx) != SF_TYPE_NUM || sf_type(vy) != SF_TYPE_NUM || !isfinite(dx) || !isfinite(dy)) {
                free(pts);
                sf_error(c, "%s: point %lld must hold two finite numbers", where, (long long)i);
            }
            pts[i * 2] = dx;
            pts[i * 2 + 1] = dy;
        }
        *out_npts = npts;
        return pts;
    }
    /* Flat {x0, y0, x1, y1, ...} */
    if ((len & 1) != 0)
        sf_error(c, "%s must hold an even number of coordinates", where);
    npts = (int)(len / 2);
    if (is_segs) {
        if (npts < 2 || (npts & 1) != 0)
            sf_error(c, "%s: segments needs pairs of endpoints (4, 8, ... numbers)", where);
        if (npts > PXL_MAX_SEGS * 2)
            sf_error(c, "%s has too many segments (max %d)", where, PXL_MAX_SEGS);
    } else {
        if (npts < 3)
            sf_error(c, "%s: polygon needs at least 3 points (6 numbers)", where);
        if (npts > 256)
            sf_error(c, "%s has too many points (max 256)", where);
    }
    pts = (double *)malloc(len * sizeof(double));
    if (pts == NULL)
        sf_error(c, "not enough memory");
    for (i = 0; i < len; i++) {
        sf_Value v = sf_listget(list, i);
        double num = sf_tonumber(v);
        if (sf_type(v) != SF_TYPE_NUM || !isfinite(num)) {
            free(pts);
            sf_error(c, "%s: coordinate %lld must be a finite number", where, (long long)i);
        }
        pts[i] = num;
    }
    *out_npts = npts;
    return pts;
}

static void occ_opts_start(sf_Call *c, const Dobj *d, PxLitExt *t, int arg, const char *where) {
    /* an Occluder's options checked before it is made (on the stage): its settings made again, else defaults */
    if (d->magic == MAGIC && d->lit != NULL)
        *t = *d->lit;
    else
        lit_defaults(t);
    if (arg >= 0 && !sf_isnil(c, arg))
        apply_occ_opts(c, t, sf_arg(c, arg), where);
}

static void occ_init(sf_Call *c) {
    Dobj *d = me(c);
    PxLitExt *e, t;
    if (pending_occ_pts != NULL) {               /* (px.occludersFromGrid: options checked there) */
        double *pts = pending_occ_pts;
        int npts = pending_occ_npts;
        pending_occ_pts = NULL;
        pending_occ_npts = 0;
        start(c, K_OCCLUDER);
        d->x = 0;
        d->y = 0;
        e = lit_ext(c, d);
        free(e->occ_pts);
        e->occ_enabled = 1;
        e->occ_shape = PXL_OCC_SEGMENTS;
        e->occ_pts = pts;
        e->occ_npts = npts;
        return;
    }
    {
        const char *kind = sf_str(c, 0);
        if (strcmp(kind, "box") == 0) {
            double w = sf_num(c, 1), h = sf_num(c, 2);
            if (!(isfinite(w) && w > 0.0 && w <= 100000.0))
                sf_argerror(c, 1, "must be more than 0 and at most 100000");
            if (!(isfinite(h) && h > 0.0 && h <= 100000.0))
                sf_argerror(c, 2, "must be more than 0 and at most 100000");
            occ_opts_start(c, d, &t, 3, "argument 4 of Occluder.init");
            start(c, K_OCCLUDER);
            e = lit_ext(c, d);
            occ_opts_copy(e, &t);
            e->occ_enabled = 1;
            e->occ_shape = PXL_OCC_BOX;
            e->occ_one_sided = 0;
            e->occ_w = w;
            e->occ_h = h;
        } else if (strcmp(kind, "circle") == 0) {
            double r = sf_num(c, 1);
            if (!(isfinite(r) && r > 0.0 && r <= 100000.0))
                sf_argerror(c, 1, "must be more than 0 and at most 100000");
            occ_opts_start(c, d, &t, 2, "argument 3 of Occluder.init");
            start(c, K_OCCLUDER);
            e = lit_ext(c, d);
            occ_opts_copy(e, &t);
            e->occ_enabled = 1;
            e->occ_shape = PXL_OCC_CIRCLE;
            e->occ_one_sided = 0;
            e->occ_r = r;
        } else if (strcmp(kind, "polygon") == 0 || strcmp(kind, "segments") == 0) {
            int is_segs = strcmp(kind, "segments") == 0;
            int npts = 0;
            double *pts;
            occ_opts_start(c, d, &t, 2, "argument 3 of Occluder.init");
            pts = parse_xy_list(c, sf_arg(c, 1), is_segs, &npts, "argument 2 of Occluder.init");
            start(c, K_OCCLUDER);
            if (is_segs) {
                d->x = 0;
                d->y = 0;
            }
            e = lit_ext(c, d);
            occ_opts_copy(e, &t);
            free(e->occ_pts);
            e->occ_enabled = 1;
            e->occ_shape = is_segs ? PXL_OCC_SEGMENTS : PXL_OCC_POLY;
            e->occ_one_sided = 0;                /* (segments of their own have no outside) */
            e->occ_pts = pts;
            e->occ_npts = npts;
        } else {
            sf_error(c, "argument 1 of Occluder.init must be 'box', 'circle', 'polygon' or 'segments' (got '%s')", kind);
        }
    }
}

static void occ_setSelfShadow(sf_Call *c) {
    lit_ext(c, me(c))->occ_self_shadow = (uint8_t)sf_bool(c, 0);
    ret_self(c);
}
static void occ_getSelfShadow(sf_Call *c) {
    Dobj *d = me(c);
    sf_retbool(c, d->lit != NULL && d->lit->occ_self_shadow != 0);
}
static void occ_setOpacity(sf_Call *c) {
    double v = sf_num(c, 0);
    if (!(isfinite(v) && v >= 0.0 && v <= 1.0))
        sf_argerror(c, 0, "must be from 0 to 1");
    lit_ext(c, me(c))->occ_opacity = (uint8_t)floor(v * 255.0 + 0.5);
    ret_self(c);
}
static void occ_getOpacity(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? (double)d->lit->occ_opacity / 255.0 : 1.0);
}
static void occ_setHeight(sf_Call *c) {
    double v = sf_num(c, 0);
    if (!(isfinite(v) && v >= 0.0 && v <= 10000.0))
        sf_argerror(c, 0, "must be from 0 to 10000");
    lit_ext(c, me(c))->occ_height = v;
    ret_self(c);
}
static void occ_getHeight(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, d->lit != NULL ? d->lit->occ_height : 40.0);
}
static void occ_setMask(sf_Call *c) {
    double v = sf_num(c, 0);
    if (!(isfinite(v) && v >= 0.0 && v <= 4294967295.0 && floor(v) == v))
        sf_argerror(c, 0, "must be an integer from 0 to 0xffffffff");
    lit_ext(c, me(c))->occ_mask = (uint32_t)v;
    ret_self(c);
}
static void occ_getMask(sf_Call *c) {
    Dobj *d = me(c);
    sf_retnum(c, (double)(d->lit != NULL ? d->lit->occ_mask : 0xFFFFFFFFu));
}

static const sf_Reg OCCLUDER[] = {
    SF_FUNC("init", occ_init, "|saaa"),
    SF_FUNC("setSelfShadow", occ_setSelfShadow, "b"), SF_FUNC("getSelfShadow", occ_getSelfShadow, ""),
    SF_FUNC("setOpacity", occ_setOpacity, "n"), SF_FUNC("getOpacity", occ_getOpacity, ""),
    SF_FUNC("setHeight", occ_setHeight, "n"), SF_FUNC("getHeight", occ_getHeight, ""),
    SF_FUNC("setOccluderMask", occ_setMask, "n"), SF_FUNC("getOccluderMask", occ_getMask, ""),
    COMMON, SF_END};

/* ---------------------------------------------------------------- registering, freeing */

/* pixel.Display (규격.md 5장): the parent of every kind, so isObj(o, px.Display) asks "is it a display object".
   It is never made itself. Each kind registers the common methods again under its own name: the method
   replaces the parent's, and its messages name the kind (argument 1 of Circle.setAlpha ...), as before. */
static void display_init(sf_Call *c) {
    sf_error(c, "pixel.Display is the parent of the display objects; make an Image, Sprite, DotMap, Shape "
                "(Circle, Rect ...), Text or Group");
}

static const sf_Reg DISPLAY[] = {SF_FUNC("init", display_init, "*"), COMMON, SF_END};

int px_dobj_register(sf_State *S) {
    static const sf_ClassReg CLASSES[] = {
        {"Display", NULL, NULL, DISPLAY, sizeof(Dobj), dobj_free},
        {"Image", "pixel.Display", NULL, IMAGE, 0, NULL},   {"ImageRegion", "pixel.Image", NULL, IMAGEREGION, 0, NULL},
        {"Sprite", "pixel.Display", NULL, SPRITE, 0, NULL}, {"ImageSheet", NULL, NULL, SHEET, sizeof(Sheet), sheet_free},
        {"NormalMap", NULL, NULL, NORMALMAP, sizeof(NmapObj), nm_free},
        {"DotMap", "pixel.Display", NULL, DOTMAP, 0, NULL},
        {"Shape", "pixel.Display", NULL, SHAPEREG, 0, NULL},
        {"Circle", "pixel.Shape", NULL, CIRCLE, 0, NULL},   {"Rect", "pixel.Shape", NULL, RECT, 0, NULL},
        {"Polygon", "pixel.Shape", NULL, POLYGON, 0, NULL}, {"Star", "pixel.Shape", NULL, STAR, 0, NULL},
        {"Heart", "pixel.Shape", NULL, HEART, 0, NULL},     {"RoundRect", "pixel.Shape", NULL, ROUNDRECT, 0, NULL},
        {"Arrow", "pixel.Shape", NULL, ARROW, 0, NULL},
        {"Text", "pixel.Display", NULL, TEXT, 0, NULL},     {"Group", "pixel.Display", NULL, GROUP, 0, NULL},
        {"PointLight", "pixel.Display", NULL, POINTLIGHT, 0, NULL},
        {"SpotLight", "pixel.Display", NULL, SPOTLIGHT, 0, NULL},
        {"DirLight", "pixel.Display", NULL, DIRLIGHT, 0, NULL},
        {"Occluder", "pixel.Display", NULL, OCCLUDER, 0, NULL},
        {"Timer", NULL, NULL, TIMER, sizeof(Tmr), timer_free},
        {"Scene", NULL, NULL, SCENE, sizeof(SceneData), NULL}};
    size_t k;
    for (k = 0; k < sizeof CLASSES / sizeof CLASSES[0]; k++) {
        int rc = sf_moduleclass(S, "pixel", &CLASSES[k]);
        if (rc != SF_OK)
            return rc;
    }
    return SF_OK;
}

void px_dobj_free(sf_State *S) {
    int k;
    state = S;
    walking++;
    for (k = 0; k < ntimers; k++)
        if (S != NULL)
            timer_end(timers[k]);
        else
            timers[k]->ended = 1;               /* (no state: removeAfter's memory is still freed) */
    walking--;
    sweep();
    free(timers);
    timers = NULL;
    ntimers = captimers = 0;
    for (k = 0; k < nstages + 1; k++) {
        Stage *s = stage_at(k);
        while (S != NULL && s->kids.n > 0)
            take_off(s->kids.items[s->kids.n - 1]);
        free(s->kids.items);
        s->kids.items = NULL;
        s->kids.n = s->kids.cap = 0;
        if (S != NULL) {
            sf_unref(S, s->sref);
            sf_unref(S, s->cref);
        }
        if (s != &first)
            free(s);
    }
    for (k = 0; k < 2; k++) {
        Stage *s = k == 0 ? &bglayer : &uilayer;
        while (S != NULL && s->kids.n > 0)
            take_off(s->kids.items[s->kids.n - 1]);
        free(s->kids.items);
        s->kids.items = NULL;
        s->kids.n = s->kids.cap = 0;
    }
    free(stages);
    stages = NULL;
    nstages = capstages = 0;
    first.x = first.rot = 0;
    first.alpha = 1;
    first.shown = 1;
    active = cur = &first;
    making = NULL;
    if (S != NULL)
        sf_unref(S, want);
    want = 0;
    memset(&tr, 0, sizeof tr);
    free(endings);
    endings = NULL;
    nendings = capendings = nshifts = nwaves = nanims = 0;
    free(later);
    later = NULL;
    nlater = caplater = nheld = 0;
    {
        int k;
        for (k = 0; k < PXW_MAX_WORKERS; k++) {
            free(scratch[k].colblock);
            free(scratch[k].colu);
            free(scratch[k].colv);
            free(scratch[k].rowcolor);
            free(scratch[k].rownorm);
            scratch[k].colblock = NULL;
            scratch[k].colu = NULL;
            scratch[k].colv = NULL;
            scratch[k].rowcolor = NULL;
            scratch[k].rownorm = NULL;
            scratch[k].cap = 0;
            pxl_band_free(&scratch[k].litbuf);
            {
                int l;
                for (l = 0; l < PX_ISO_MAX; l++) {
                    free(scratch[k].layers[l]);
                    scratch[k].layers[l] = NULL;
                    scratch[k].layer_cap[l] = 0;
                }
            }
        }
    }
    free(parts);
    parts = NULL;
    nparts = capparts = 0;
    compose_free();
    free(upd_buf);
    upd_buf = NULL;
    cap_upd = nupdaters = 0;
    npressed = 0;
    memset(presses, 0, sizeof presses);
    bodies_free();
    free(watches);
    free(outs);
    watches = NULL;
    outs = NULL;
    nwatches = capwatches = 0;
    serials = 0;
}

/* ---------------------------------------------------------------- the status layer (규격.md 8장) */

static void stats_of(const List *l, int *counts, size_t *bytes) {
    int k;
    for (k = 0; k < l->n; k++) {
        const Dobj *d = l->items[k];
        if (d->kind >= 0 && d->kind < NKINDS)
            counts[d->kind]++;
        if (d->pix != NULL)
            *bytes += (size_t)d->w * (size_t)d->h * sizeof(uint32_t);
        if (d->cells != NULL)
            *bytes += (size_t)d->gw * (size_t)d->gh;
        if (d->pts != NULL)
            *bytes += (size_t)d->npts * 2 * sizeof(double);
        if (d->anim != NULL && d->anim->frames != NULL)
            *bytes += d->anim->n * sizeof(int);
        if (d->hpoly != NULL)
            *bytes += sizeof(HitPoly);
        *bytes += d->textlen + (size_t)d->kids.cap * sizeof(Dobj *);
        if (d->kind == K_GROUP)
            stats_of(&d->kids, counts, bytes);
    }
}

void px_dobj_stats(int *counts, size_t *bytes) {
    int k;
    const Pic *p;
    memset(counts, 0, NKINDS * sizeof(int));
    *bytes = 0;
    for (p = pics; p != NULL; p = p->next)     /* (each picture once, however many hold it; a sheet's too) */
        *bytes += (size_t)p->w * (size_t)p->h * sizeof(uint32_t);
    for (k = 0; k < nroots(); k++) {            /* (the hidden scenes' too: they are kept) */
        *bytes += (size_t)root_at(k)->kids.cap * sizeof(Dobj *);
        stats_of(&root_at(k)->kids, counts, bytes);
    }
}


/* ---------------------------------------------------------------- the update phase (5장) */

static int walk_updaters(List *l, Dobj ***out, int *n, int *cap) {
    /* every object with a Sofia update() in drawing order (a group, then its children) */
    int k;
    for (k = 0; k < l->n; k++) {
        Dobj *d = l->items[k];
        if (d->has_update) {
            if (*n == *cap) {
                int nc = *cap ? *cap * 2 : 64;
                Dobj **more = (Dobj **)realloc(*out, (size_t)nc * sizeof(Dobj *));
                if (more == NULL)
                    return 0;
                *out = more;
                *cap = nc;
            }
            (*out)[(*n)++] = d;
        }
        if (d->kind == K_GROUP && !walk_updaters(&d->kids, out, n, cap))
            return 0;
    }
    return 1;
}

static int walk_shown_updaters(Dobj ***out, int *n, int *cap) {
    /* the objects with update() of bg, the scenes that are shown and ui, in drawing order */
    int k;
    for (k = 0; k < nroots(); k++)
        if (root_at(k)->shown && !walk_updaters(&root_at(k)->kids, out, n, cap))
            return 0;
    return 1;
}

static int list_busy(const List *l) {
    int k;
    for (k = 0; k < l->n; k++) {
        const Dobj *d = l->items[k];
        if (d->moving != 0 || shifting(d) || waving(d) || animating(d) || d->flash != NULL || d->blink != NULL
            || d->has_update)
            return 1;
        if (d->kind == K_GROUP && list_busy(&d->kids))
            return 1;
    }
    return 0;
}

static int pressable(void);

int px_has_updates(sf_State *S) {
    int k, any = px.update_ref != 0 || want != 0 || tr.running || body_busy() || pressable();
    for (k = 0; !any && k < ntimers; k++)       /* (a paused one waits for code that runs; so does an object's
                                                   in a hidden scene) */
        any = !timers[k]->ended && !timers[k]->paused && (timers[k]->owner == NULL || scene_of(timers[k]->owner)->shown);
    for (k = 0; !any && k < nstages + 1; k++)
        any = stage_at(k)->shown && stage_at(k)->sref != 0
              && sf_member(S, sf_getref(S, stage_at(k)->sref), "update") == SF_MSOFIA;
    for (k = 0; !any && k < nroots(); k++)
        if (root_at(k)->shown && list_busy(&root_at(k)->kids))
            any = 1;
    return any;
}

/* ---------------------------------------------------------------- the movement step (규격.md 7장, 5.1) */

static void move_list(List *l, double dt) {
    /* no Sofia code runs here, so the lists do not change while they are walked */
    int k;
    for (k = 0; k < l->n; k++) {
        Dobj *d = l->items[k];
        int sh = shifting(d);
        if (sh && d->shift->i == 0)
            shift_start(d);                     /* (a step's first frame: from where it is, before the changes) */
        if (d->moving != 0) {
            if (d->body == NULL || d->body->kind == 1) {    /* (a dynamic body's place is the physics', 5.5) */
                d->x += d->dx * dt;
                d->y += d->dy * dt;
                d->rot += d->drot * dt;
            }
            d->sx += d->dsx * dt;
            d->sy += d->dsy * dt;
            if (d->moving & 8) {                /* alpha stays 0..1 (setAlpha's range); dalpha stays as set */
                double a = d->alpha + d->dalpha * dt;
                d->alpha = a < 0 ? 0 : a > 1 ? 1 : a;
            }
        }
        if (sh)
            shift_step(d);                      /* (its values over the changes) */
        if (waving(d))
            wave_step(d);                       /* (after its shift: an ending after the shift's) */
        if (animating(d))
            anim_step(d);                       /* (then its play's) */
        if (d->flash != NULL)
            pulse_step(&d->flash);
        if (d->blink != NULL)
            pulse_step(&d->blink);
        if (d->kind == K_GROUP)
            move_list(&d->kids, dt);
    }
}

void px_move(void) {
    /* every object's changes a second, for one frame: the first step of a frame, so frame f's code (px.run,
       update, timers) and its picture see the objects as they are at px.time() = f / FPS, and a change made
       on frame f counts from then on (the next step). An object made on frame f moves from frame f + 1.
       A hidden scene's objects stay; a transition moves its two scenes */
    int k;
    nendings = 0;
    for (k = 0; k < nroots(); k++)
        if (root_at(k)->shown)
            move_list(&root_at(k)->kids, 1.0 / px.fps);
    bodies_frame();                             /* (then the bodies' steps, 5.5) */
    tr_frame();
}

const char *px_update(sf_State *S, size_t *len) {
    /* the shown scenes' update(dt) (in the order they were made), then each object's, in drawing order as it
       was when the phase began: an object made during the phase waits for the next frame, one removed is
       skipped */
    int n = 0, k;
    const char *err = NULL;
    state = S;
    if (nupdaters > 0 && !walk_shown_updaters(&upd_buf, &n, &cap_upd)) {
        *len = 17;
        return "not enough memory";
    }
    in_phase = 1;
    for (k = 0; k < nstages + 1 && err == NULL; k++)
        if (stage_at(k)->shown)
            err = hook(S, stage_at(k), "update", 1, len);
    for (k = 0; k < n && err == NULL; k++) {
        Dobj *d = upd_buf[k];
        sf_Value obj;
        int rc;
        if (d->ref <= 0 || !scene_of(d)->shown)
            continue;                           /* (removed, or gone into a hidden scene, during the phase) */
        obj = sf_getref(S, d->ref);
        cur = scene_of(d);                      /* (objects it makes go into its scene) */
        if (sf_push(S, obj) != SF_OK || sf_pushnum(S, 1.0 / px.fps) != SF_OK) {
            *len = 17;
            err = "not enough memory";
        } else if ((rc = sf_pcallmethod(S, "update", 1)) != SF_OK)
            err = keep_error(S, len);
        else if (sf_istrue(sf_at(S, -1)) && sf_type(sf_at(S, -1)) == SF_TYPE_BOOL)
            take_off(d);                        /* update gave true: removed (규격 3장) */
        sf_settop(S, 0);
        cur = active;
    }
    after_phase(S);
    return err;
}

/* ---------------------------------------------------------------- drawing (규격.md 3장, 4장) */

typedef struct Mat {                    /* screen = (a u + b v + tx, c u + d v + ty) */
    double a, b, c, d, tx, ty;
} Mat;

static void sincos_deg(double deg, double *s, double *co) {
    /* quarter turns exactly: they lose no point */
    double t = fmod(deg, 360.0);
    if (t < 0)
        t += 360.0;
    if (t >= 360.0)
        t = 0;                                  /* (a hair below 0 rounds up to 360) */
    if (t == 0) {
        *s = 0;
        *co = 1;
    } else if (t == 90) {
        *s = 1;
        *co = 0;
    } else if (t == 180) {
        *s = 0;
        *co = -1;
    } else if (t == 270) {
        *s = -1;
        *co = 0;
    } else {
        *s = sin(t * 3.14159265358979323846 / 180.0);
        *co = cos(t * 3.14159265358979323846 / 180.0);
    }
}

static Mat local(const Dobj *d) {
    /* translate(x, y) . rotate(rot, clockwise on the screen) . scale(sx, sy); a wave over them (5.4) */
    Mat m;
    double s, co, x = d->x, y = d->y, rot = d->rot, sx = d->sx, sy = d->sy;
    if (d->wave != NULL && d->wave->w != 0) {
        const Wave *v = d->wave;
        double w = v->w;
        unsigned has = v->st.has;
        if (has & (1u << F_X))
            x += v->st.to[F_X] * w;
        if (has & (1u << F_Y))
            y += v->st.to[F_Y] * w;
        if (has & (1u << F_ROT))
            rot += v->st.to[F_ROT] * w;
        if (has & (1u << F_SX))
            sx *= 1 + (v->st.to[F_SX] - 1) * w;
        if (has & (1u << F_SY))
            sy *= 1 + (v->st.to[F_SY] - 1) * w;
    }
    sincos_deg(rot, &s, &co);
    m.a = co * sx;
    m.b = -s * sy;
    m.c = s * sx;
    m.d = co * sy;
    m.tx = x;
    m.ty = y;
    return m;
}

static double drawn_alpha(const Dobj *d, double alpha) {
    /* the alpha d is drawn with, its parents' alpha given: hide(), a blink's off half, a wave's factor */
    double a;
    if (d->hidden || (d->blink != NULL && d->blink->on))
        return 0;
    a = alpha * d->alpha;
    if (d->wave != NULL && d->wave->w != 0 && (d->wave->st.has & (1u << F_ALPHA))) {
        double f = 1 + (d->wave->st.to[F_ALPHA] - 1) * d->wave->w;
        a *= f < 0 ? 0 : f > 1 ? 1 : f;
    }
    return a;
}

static Mat times(const Mat *p, const Mat *q) {
    Mat m;
    m.a = p->a * q->a + p->b * q->c;
    m.b = p->a * q->b + p->b * q->d;
    m.c = p->c * q->a + p->d * q->c;
    m.d = p->c * q->b + p->d * q->d;
    m.tx = p->a * q->tx + p->b * q->ty + p->tx;
    m.ty = p->c * q->tx + p->d * q->ty + p->ty;
    return m;
}

/* The one transform of the host (규격.md 3장): drawing, getGlobalXY and globalToLocal all use it, so a point is
   found where it is drawn. world(d): the parents' transforms and d's own, from the screen down; for a group it
   maps its children's coordinates, for the others the object's own (its anchor at (0, 0); the drawing adds
   the anchor's place in the picture, place_at). */
static int stage_moved(const Stage *s) {
    return s != NULL && (s->x != 0 || s->rot != 0);
}

static Mat stage_mat(const Stage *s) {
    /* a scene a transition moves: turned about the screen's (0, 0), then along x */
    Mat m;
    double sn, co;
    sincos_deg(s->rot, &sn, &co);
    m.a = co;
    m.b = -sn;
    m.c = sn;
    m.d = co;
    m.tx = s->x;
    m.ty = 0;
    return m;
}

static Mat world(const Dobj *d) {
    Mat l = local(d);
    if (d->parent != NULL) {
        Mat p = world(d->parent);
        return times(&p, &l);
    }
    if (stage_moved(d->stage)) {
        Mat p = stage_mat(d->stage);
        return times(&p, &l);
    }
    return l;
}

typedef struct Inv {                    /* (u, v) = (a dx + b dy, c dx + d dy), dx = X - tx, dy = Y - ty */
    double a, b, c, d, tx, ty;
} Inv;

/* 0 when there is no way back: a scale of 0, nan or infinity in it, or so large or small a scale that the
   way back is not a finite number */
static int invert(const Mat *m, Inv *iv) {
    double det;
    if (!(isfinite(m->a) && isfinite(m->b) && isfinite(m->c) && isfinite(m->d) && isfinite(m->tx)
          && isfinite(m->ty)))
        return 0;
    det = m->a * m->d - m->b * m->c;
    if (det == 0 || !isfinite(det))
        return 0;
    iv->a = m->d / det;
    iv->b = -m->b / det;
    iv->c = -m->c / det;
    iv->d = m->a / det;
    iv->tx = m->tx;
    iv->ty = m->ty;
    return isfinite(iv->a) && isfinite(iv->b) && isfinite(iv->c) && isfinite(iv->d);
}

static void back(const Inv *iv, double X, double Y, double *u, double *v) {
    double dx = X - iv->tx, dy = Y - iv->ty;
    *u = iv->a * dx + iv->b * dy;
    *v = iv->c * dx + iv->d * dy;
}

static void ret_xy(sf_Call *c, double x, double y) {
    /* {x = ..., y = ...}: one value (명세 10.1) */
    sf_State *S = sf_state(c);
    sf_pushdict(S);
    sf_pushnum(S, x);
    sf_setkey(S, "x");
    sf_pushnum(S, y);
    sf_setkey(S, "y");
    sf_ret(c, sf_at(S, -1));
}

static void m_getGlobalXY(sf_Call *c) {
    /* where the object's own point (x, y) is on the screen; no arguments: (0, 0), its anchor (a group's own
       point (0, 0)) */
    Dobj *d = me(c);
    Mat m = world(d);
    double u = 0, v = 0;
    if (sf_nargs(c) == 1)
        sf_error(c, "%s.getGlobalXY takes no arguments, or x and y", name_of(d));
    if (sf_nargs(c) == 2) {
        u = sf_num(c, 0);
        v = sf_num(c, 1);
    }
    ret_xy(c, m.a * u + m.b * v + m.tx, m.c * u + m.d * v + m.ty);
}

static void m_globalToLocal(sf_Call *c) {
    /* the screen point (x, y) in the object's own coordinates; nil when there is no way back */
    Mat m = world(me(c));
    Inv iv;
    double u, v;
    if (!invert(&m, &iv)) {
        sf_retnil(c);
        return;
    }
    back(&iv, sf_num(c, 0), sf_num(c, 1), &u, &v);
    ret_xy(c, u, v);
}

/* Where the CPU has a floor instruction (x86-64 with SSE4.1, ARM64) GCC and clang make the builtins that one
   instruction (roundsd, frintm/frintp): a fifth of the drawing's time otherwise (8단계). Its -0 for -0 (and for
   ceil of -0.5) is the integer path's 0: every use here compares, adds or converts the result, so the picture
   is the same. */
#if (defined(__GNUC__) || defined(__clang__)) && (defined(__SSE4_1__) || defined(__aarch64__))
#define PX_FLOOR_INSN 1
#else
#define PX_FLOOR_INSN 0
#endif

static inline double fast_floor(double x) {
    /* exact IEEE-754 floor without a libm call for |x| < 2^52 (every screen/object coordinate) */
#if PX_FLOOR_INSN
    return __builtin_floor(x);
#else
    if (x >= -4503599627370496.0 && x < 4503599627370496.0) {
        int64_t i = (int64_t)x;
        return (double)(x < (double)i ? i - 1 : i);
    }
    return floor(x);
#endif
}

static inline double fast_ceil(double x) {
#if PX_FLOOR_INSN
    return __builtin_ceil(x);
#else
    if (x >= -4503599627370496.0 && x < 4503599627370496.0) {
        int64_t i = (int64_t)x;
        return (double)(x > (double)i ? i + 1 : i);
    }
    return ceil(x);
#endif
}

static inline uint32_t clamp_u8(double x) {
    if (x <= 0.0)
        return 0;
    if (x >= 255.0)
        return 255;
    return (uint32_t)(x + 0.5);
}

static inline void blend(uint32_t *out, uint32_t col, double a) {
    if (a >= 1) {
        *out = col & 0xFFFFFF;
        return;
    }
    {
        uint32_t o = *out;
        double ia = 1.0 - a;
        uint32_t r = (uint32_t)((((col >> 16) & 0xFF) * a + ((o >> 16) & 0xFF) * ia) + 0.5);
        uint32_t g = (uint32_t)((((col >> 8) & 0xFF) * a + ((o >> 8) & 0xFF) * ia) + 0.5);
        uint32_t b = (uint32_t)(((col & 0xFF) * a + (o & 0xFF) * ia) + 0.5);
        *out = (r << 16) | (g << 8) | b;
    }
}

static inline void put_rgb(uint32_t *out, uint32_t col, double a, uint8_t mode) {
    double pr, pg, pb, dr, dg, db, rr, rg, rb, ia;
    uint32_t o;
    if (mode == BLEND_NORMAL) {
        blend(out, col, a);
        return;
    }
    o = *out;
    dr = (double)((o >> 16) & 0xFFu);
    dg = (double)((o >> 8) & 0xFFu);
    db = (double)(o & 0xFFu);
    pr = (double)((col >> 16) & 0xFFu) * a;
    pg = (double)((col >> 8) & 0xFFu) * a;
    pb = (double)(col & 0xFFu) * a;
    switch (mode) {
    case BLEND_ADD:
        rr = dr + pr;
        rg = dg + pg;
        rb = db + pb;
        break;
    case BLEND_MULTIPLY:
        ia = 1.0 - a;
        rr = dr * ia + dr * pr / 255.0;
        rg = dg * ia + dg * pg / 255.0;
        rb = db * ia + db * pb / 255.0;
        break;
    default:                                    /* BLEND_SCREEN */
        rr = dr + pr - dr * pr / 255.0;
        rg = dg + pg - dg * pg / 255.0;
        rb = db + pb - db * pb / 255.0;
        break;
    }
    *out = (clamp_u8(rr) << 16) | (clamp_u8(rg) << 8) | clamp_u8(rb);
}

static inline void put_layer_premul(uint32_t *dst, double pr, double pg, double pb, double as, uint8_t mode) {
    /* premultiplied 8-bit ARGB layer compositing (reduces to put_rgb at ab == 1) */
    uint32_t o = *dst;
    double ab = (double)((o >> 24) & 0xFFu) / 255.0;
    double br = (double)((o >> 16) & 0xFFu);
    double bg = (double)((o >> 8) & 0xFFu);
    double bb = (double)(o & 0xFFu);
    double ias = 1.0 - as, iab = 1.0 - ab;
    double rr, rg, rb, ao;
    switch (mode) {
    case BLEND_NORMAL:
        rr = pr + br * ias;
        rg = pg + bg * ias;
        rb = pb + bb * ias;
        ao = as + ab * ias;
        break;
    case BLEND_ADD:
        rr = br + pr;
        rg = bg + pg;
        rb = bb + pb;
        ao = ab + as;
        if (ao > 1.0)
            ao = 1.0;
        break;
    case BLEND_MULTIPLY:
        rr = br * ias + pr * iab + br * pr / 255.0;
        rg = bg * ias + pg * iab + bg * pg / 255.0;
        rb = bb * ias + pb * iab + bb * pb / 255.0;
        ao = as + ab * ias;
        break;
    default:                                    /* BLEND_SCREEN */
        rr = br + pr - br * pr / 255.0;
        rg = bg + pg - bg * pg / 255.0;
        rb = bb + pb - bb * pb / 255.0;
        ao = as + ab * ias;
        break;
    }
    *dst = (clamp_u8(ao * 255.0) << 24) | (clamp_u8(rr) << 16) | (clamp_u8(rg) << 8) | clamp_u8(rb);
}

static inline void put_px(const Surf *surf, uint32_t *dst, uint32_t col, double a, uint8_t mode) {
    if (!surf->layer)
        put_rgb(dst, col, a, mode);
    else if (mode == BLEND_NORMAL && a >= 1.0)
        *dst = 0xFF000000u | (col & 0xFFFFFFu); /* (exactly what put_layer_premul gives an opaque point) */
    else {
        double pr = (double)((col >> 16) & 0xFFu) * a;
        double pg = (double)((col >> 8) & 0xFFu) * a;
        double pb = (double)(col & 0xFFu) * a;
        put_layer_premul(dst, pr, pg, pb, a, mode);
    }
}

static inline void composite_layer_px(const Surf *parent, uint32_t *dst, uint32_t src_pm, double ga, uint8_t mode) {
    double as = (double)((src_pm >> 24) & 0xFFu) / 255.0 * ga;
    double pr = (double)((src_pm >> 16) & 0xFFu) * ga;
    double pg = (double)((src_pm >> 8) & 0xFFu) * ga;
    double pb = (double)(src_pm & 0xFFu) * ga;
    if (parent->layer) {
        put_layer_premul(dst, pr, pg, pb, as, mode);
        return;
    }
    {
        uint32_t o = *dst;
        double dr = (double)((o >> 16) & 0xFFu);
        double dg = (double)((o >> 8) & 0xFFu);
        double db = (double)(o & 0xFFu);
        double ias = 1.0 - as, rr, rg, rb;
        switch (mode) {
        case BLEND_NORMAL:
            rr = pr + dr * ias;
            rg = pg + dg * ias;
            rb = pb + db * ias;
            break;
        case BLEND_ADD:
            rr = dr + pr;
            rg = dg + pg;
            rb = db + pb;
            break;
        case BLEND_MULTIPLY:
            rr = dr * ias + dr * pr / 255.0;
            rg = dg * ias + dg * pg / 255.0;
            rb = db * ias + db * pb / 255.0;
            break;
        default:                                /* BLEND_SCREEN */
            rr = dr + pr - dr * pr / 255.0;
            rg = dg + pg - dg * pg / 255.0;
            rb = db + pb - db * pb / 255.0;
            break;
        }
        *dst = (clamp_u8(rr) << 16) | (clamp_u8(rg) << 8) | clamp_u8(rb);
    }
}

static void composite_lit_row(const Surf *parent, uint32_t *dst, const uint32_t *src, int x0, int x1,
                              double alpha, uint8_t mode) {
    int x;
    if (!diag_plain && mode == BLEND_NORMAL && alpha == 1.0) {
        /* Opaque source-over discards the destination. Only layers store the alpha byte. */
        uint32_t mask = parent->layer ? 0xFFFFFFFFu : 0xFFFFFFu;
        for (x = x0; x <= x1; x++) {
            uint32_t q = src[x];
            if ((q >> 24) == 255u)
                dst[x] = q & mask;
            else if (q != 0)                    /* including emissive RGB at zero alpha */
                composite_layer_px(parent, &dst[x], q, 1.0, BLEND_NORMAL);
        }
    } else {
        for (x = x0; x <= x1; x++)
            if (src[x] != 0)
                composite_layer_px(parent, &dst[x], src[x], alpha, mode);
    }
}

static inline uint32_t grad_eval_stops(const PxGrad *g, double t) {
    int k;
    if (g->nstops == 2 && g->default_pos)
        return px_mix_argb(g->col[0], g->col[1], t);
    if (t <= g->pos[0])
        return g->col[0];
    if (t >= g->pos[g->nstops - 1])
        return g->col[g->nstops - 1];
    for (k = 0; k < g->nstops - 1; k++) {
        if (t <= g->pos[k + 1]) {
            double span = g->pos[k + 1] - g->pos[k];
            if (span <= 0.0)
                return g->col[k + 1];
            return px_mix_argb(g->col[k], g->col[k + 1], (t - g->pos[k]) / span);
        }
    }
    return g->col[g->nstops - 1];
}

static inline uint32_t grad_sample(const PxGrad *g, const PxGradEval *ev, double gi, double gj) {
    double t;
    if (g->mode == GRAD_LINEAR)
        t = ((gi + 0.5) * g->gx + (gj + 0.5) * g->gy - ev->a) * ev->b;
    else {
        double dx = (gi + 0.5) - ev->a, dy = (gj + 0.5) - ev->b;
        t = hypot(dx, dy) * ev->c;
    }
    return grad_eval_stops(g, t);
}

static void extent(const Dobj *d, double *hw, double *hh) {
    /* half the object's size in its own coordinates, a point more on each side */
    switch (d->kind) {
    case K_CIRCLE: *hw = *hh = d->r + 1.5; break;
    case K_RECT: *hw = d->rw / 2.0 + 1; *hh = d->rh / 2.0 + 1; break;
    case K_SHAPE:
        *hw = (-d->ou > d->ou + d->gw ? -d->ou : d->ou + d->gw) + 1;
        *hh = (-d->ov > d->ov + d->gh ? -d->ov : d->ov + d->gh) + 1;
        break;
    default: *hw = d->w / 2.0 + 1; *hh = d->h / 2.0 + 1; break;
    }
}

/* Dot drawing (규격.md 3장): every point of an object shows as an upright rectangle of bw x bh screen points,
   turned or not. The screen is cut into such blocks, laid from the corner of the object's point grid, and a
   block takes the color of the object point under its center. bw is what one object step moves on the
   screen's x (the length of the transform's first row), bh on y: scale 4 turned 45 degrees gives 4 x 4
   blocks. Not turned, a block is one point of the object exactly, as plain sampling. */
static void grid_corner(const Dobj *d, double *ou, double *ov) {
    /* the top left corner of the object's point grid, in its own coordinates */
    switch (d->kind) {
    case K_CIRCLE: *ou = *ov = -(d->r + 0.5); break;
    case K_RECT: *ou = -d->rw / 2.0; *ov = -d->rh / 2.0; break;
    case K_SHAPE: *ou = d->ou; *ov = d->ov; break;
    default: *ou = -d->w / 2.0; *ov = -d->h / 2.0; break;
    }
}

static void size_of(const Dobj *d, double *w, double *h) {
    /* its point grid's size, getWidth() x getHeight(): what the anchor is a ratio of */
    switch (d->kind) {
    case K_CIRCLE: *w = *h = 2.0 * d->r + 1; break;
    case K_RECT: *w = d->rw; *h = d->rh; break;
    case K_SHAPE: *w = d->gw; *h = d->gh; break;
    default: *w = d->w; *h = d->h; break;
    }
}

static void grad_prepare(const Dobj *d, const PxGrad *g, PxGradEval *ev) {
    double gw, gh;
    if (g == NULL) {
        ev->a = ev->b = ev->c = 0.0;
        return;
    }
    size_of(d, &gw, &gh);
    if (g->mode == GRAD_LINEAR) {
        double x1 = gw > 1.0 ? gw - 0.5 : 0.5;
        double y1 = gh > 1.0 ? gh - 0.5 : 0.5;
        double gx = g->gx, gy = g->gy;
        double p0 = gx * 0.5 + gy * 0.5;
        double p1 = gx * x1 + gy * 0.5;
        double p2 = gx * 0.5 + gy * y1;
        double p3 = gx * x1 + gy * y1;
        double lo = p0, hi = p0;
        if (p1 < lo) lo = p1;
        if (p2 < lo) lo = p2;
        if (p3 < lo) lo = p3;
        if (p1 > hi) hi = p1;
        if (p2 > hi) hi = p2;
        if (p3 > hi) hi = p3;
        ev->a = lo;
        ev->b = (hi - lo) > 1e-9 ? 1.0 / (hi - lo) : 0.0;
        ev->c = 0.0;
    } else {
        double rad;
        ev->a = gw * 0.5 + g->cx;
        ev->b = gh * 0.5 + g->cy;
        if (g->has_r)
            rad = g->r;
        else if (d->kind == K_CIRCLE)
            rad = d->r > 0 ? (double)d->r : 0.5;
        else {
            double xh = gw > 1.0 ? (gw - 1.0) * 0.5 : 0.5;
            double yh = gh > 1.0 ? (gh - 1.0) * 0.5 : 0.5;
            rad = hypot(xh, yh);
        }
        /* a radius too small to hold a point still ends at it: past it, the last color */
        ev->c = isfinite(rad) ? 1.0 / (rad > 1e-9 ? rad : 1e-9) : 0.0;
    }
}

static double block(double a, double b) {
    /* a block side: the length of a row of the transform, made exact when it is a hair off a multiple of
       1/2^20 (a turn's sin and cos: scale 2 turned 3 degrees is 2 again, so a circle keeps its shape) */
    double s = hypot(a, b), r = nearbyint(s * 1048576.0) / 1048576.0;
    return fabs(r - s) <= 1e-9 * s ? r : s;
}

/* The drawing in bands (규격.md 3장): first each object's place on the screen, once, in drawing order (a Part:
   its way back, block sides, grid corner, the screen box it may touch); then the screen's rows in bands of
   BAND rows, shared out among the workers (pxw_parallel: each takes the next band when it is done with
   one, so a slow core does fewer): a band is its background,
   then every part that reaches it, in drawing order, with the same expressions as the whole object at once,
   in its own rows only. So any number of workers gives the same picture, point for point. */
typedef struct Part {
    const Dobj *d;
    Inv iv;
    double ox, oy;                      /* the anchor from the center: the way back gives (u, v) from it */
    double alpha, bw, bh, cx, cy;
    PxGradEval fev, tev;                /* fill gradient and tint gradient precomputed parameters */
    uint32_t flash;                     /* flash silhouette RGB, or NOTINT */
    uint32_t mul;                       /* accumulated multiply tint ARGB (0xFFFFFFFF identity) */
    int16_t X0, X1, Y0, Y1;
    int clip;                           /* -1, or clips[] whose rows each cut it (X0 .. Y1 have its box) */
    int lit_id;                         /* OP_LIT_BEGIN/END: index in lit_groups[]; OP_DRAW: -1 or active lit_id */
    PxlNormMat nmat;                    /* OP_DRAW inside lit group: quantized 2x2 inverse-transpose normal xform */
    const PxlNormalMap *lit_nmap;       /* OP_DRAW: active NormalMap (NULL if flat or analytic) */
    uint8_t op;                         /* OP_DRAW, OP_LAYER_BEGIN/END, OP_LIT_BEGIN/END */
    uint8_t blend;                      /* BLEND_NORMAL .. BLEND_SCREEN */
    uint8_t mat_id;                     /* OP_DRAW inside lit group: material table index (0..255) */
    uint8_t lit_norm_mode;              /* OP_DRAW inside lit group: PXL_NORM_NONE .. PXL_NORM_BEVEL */
} Part;

static inline uint32_t flash_pixel(uint32_t p, uint32_t flash, uint32_t mul) {
    /* flash: the flash RGB over the point's alpha times the tint's alpha (a tint that hides it keeps it hidden) */
    uint32_t a = (p >> 24) & 0xFFu;
    if ((mul >> 24) != 0xFFu)
        a = (a * ((mul >> 24) & 0xFFu) + 127u) / 255u;
    return a != 0 ? (a << 24) | flash : 0;
}

/* the shaded point of part p under object coordinates (u, v): ARGB with A 0..255 (A 0 for none).
   Applies fill gradient, local tint gradient and accumulated solid multiply tint; a flash replaces their RGB
   (not their alpha). */
static uint32_t sample_shaded(const Part *p, double u, double v) {
    const Dobj *d = p->d;
    uint32_t col = 0;
    double gi = 0.0, gj = 0.0;
    switch (d->kind) {
    case K_IMAGE:
    case K_SPRITE: {
        double i = fast_floor(u + d->w / 2.0), j = fast_floor(v + d->h / 2.0);
        if (d->pic == NULL || !(i >= 0 && j >= 0 && i < d->w && j < d->h))
            return 0;
        gi = i;
        gj = j;
        col = d->pic->pix[((size_t)d->ry + (size_t)j) * (size_t)d->pic->w + (size_t)d->rx + (size_t)i];
        break;
    }
    case K_DOTMAP:
    case K_TEXT: {
        double i = fast_floor(u + d->w / 2.0), j = fast_floor(v + d->h / 2.0);
        uint32_t pxv;
        if (d->pix == NULL || !(i >= 0 && j >= 0 && i < d->w && j < d->h))
            return 0;
        gi = i;
        gj = j;
        pxv = d->pix[(size_t)j * (size_t)d->w + (size_t)i];
        col = d->kind == K_TEXT ? (pxv ? (d->grad != NULL ? grad_sample(d->grad, &p->fev, i, j) : d->color) : 0) : pxv;
        break;
    }
    case K_CIRCLE: {
        double i = fast_floor(u + d->r + 0.5) - d->r, j = fast_floor(v + d->r + 0.5) - d->r;
        double rr = (double)d->r * d->r + d->r, q = i * i + j * j;
        int inner = d->r - d->lw;
        if (!(q <= rr))
            return 0;
        gi = i + d->r;
        gj = j + d->r;
        if (d->line.set && (d->line.argb >> 24) && (inner < 0 || q > (double)inner * inner + inner))
            col = d->line.argb;
        else if (d->grad != NULL)
            col = grad_sample(d->grad, &p->fev, gi, gj);
        else
            col = d->fill.set && (d->fill.argb >> 24) ? d->fill.argb : 0;
        break;
    }
    case K_RECT: {
        double i = fast_floor(u + d->rw / 2.0), j = fast_floor(v + d->rh / 2.0);
        if (!(i >= 0 && j >= 0 && i < d->rw && j < d->rh))
            return 0;
        gi = i;
        gj = j;
        if (d->line.set && (d->line.argb >> 24) && (i < d->lw || j < d->lw || i >= d->rw - d->lw || j >= d->rh - d->lw))
            col = d->line.argb;
        else if (d->grad != NULL)
            col = grad_sample(d->grad, &p->fev, i, j);
        else
            col = d->fill.set && (d->fill.argb >> 24) ? d->fill.argb : 0;
        break;
    }
    case K_SHAPE: {
        double i = fast_floor(u - d->ou), j = fast_floor(v - d->ov);
        unsigned char q;
        if (d->cells == NULL || !(i >= 0 && j >= 0 && i < d->gw && j < d->gh))
            return 0;
        q = d->cells[(size_t)j * (size_t)d->gw + (size_t)i];
        if (q == 0)
            return 0;
        gi = i;
        gj = j;
        if (q == 2 && d->line.set && (d->line.argb >> 24))
            col = d->line.argb;
        else if (d->grad != NULL)
            col = grad_sample(d->grad, &p->fev, i, j);
        else
            col = d->fill.set && (d->fill.argb >> 24) ? d->fill.argb : 0;
        break;
    }
    default:
        return 0;
    }
    if ((col >> 24) == 0)
        return 0;
    if (d->tint_grad != NULL) {
        uint32_t tg = grad_sample(d->tint_grad, &p->tev, gi, gj);
        if (p->flash != NOTINT)
            col = flash_pixel(col, 0, tg | 0xFFFFFFu);  /* (the gradient's alpha only) */
        else
            col = px_mul_argb(col, tg);
        if ((col >> 24) == 0)
            return 0;
    }
    if (p->flash != NOTINT)
        return flash_pixel(col, p->flash, p->mul);
    return px_mul_argb(col, p->mul);
}

#define BAND 8                          /* screen rows a band */
#define ONE_WORKER 100000               /* points (the parts' boxes and the screen) drawn by the caller alone */

/* each band's parts, in drawing order (made once a picture, so a band looks only at its own): band b's are
   parts[band_parts[i]] for i in band_first[b] .. band_first[b + 1] - 1. binned 0: no memory for them, each
   band looks at every part */
static size_t *band_first, *band_parts, cap_first, cap_bparts;
static int binned;
static int max_iso_depth;               /* deepest isolated blend group encountered in flatten() */

/* flattened visible non-group objects (and isolated group layer markers) for parallel collect (px_compose):
   parent transforms live in collect_mats so a group of thousands of objects shares one matrix entry */
typedef struct DrawItem {
    const Dobj *d;
    double alpha;
    uint32_t flash;
    uint32_t mul;
    int parent;                         /* -1: no parent transform; else index in collect_mats[] */
    int lit_id;                         /* OP_LIT_BEGIN/END or OP_DRAW inside lit group: index in lit_groups[] */
    uint8_t op;                         /* OP_DRAW, OP_LAYER_BEGIN/END, OP_LIT_BEGIN/END */
    uint8_t blend;
    uint8_t mat_id;
} DrawItem;
static DrawItem *draw_items;
static size_t ndraw_items, capdraw_items;
static Mat *collect_mats;
static uint8_t *collect_trans;          /* 1: pure translation (a == 1, b == 0, c == 0, d == 1) */
static int *collect_clip;               /* the clip the children of that group are in: -1 none, else clips[] */
static int ncollect_mats, capcollect_mats;

/* A Group's clip (규격.md 6.6): its box drawn like a Rect of that box in the group (the dot drawing above:
   blocks of bw x bh screen points laid from the corner of the box, a block in when its center, taken back
   into the group's coordinates, is in the box: left and top sides in). A screen point of the group's objects
   shows when it is such a point of every clip around it. So a clip the size of a Rect in it, at the same
   place, cuts nothing off it, turned, scaled or flipped; and a press goes through where the clip lets the
   screen point show.
   Each test (the box's four sides) turns at most once along a row of the screen, or a column: the block's
   center and then u and v are rounded sums of terms that each grow, or each shrink, with the point. So the
   points of a row in a clip are one run, found by halving, exactly the ones the test lets through. An upright
   group's clip (b = c = 0) is a screen box: its rows are all the same run, and its columns */
typedef struct Clip {
    Inv iv;                             /* the screen to the group's coordinates */
    double cx, cy, bw, bh;              /* the screen corner of the box, the block sides (as a Part's) */
    double mx, my, hw, hh;              /* the box in the group's coordinates: its center, half its sides */
    int X0, X1, Y0, Y1;                 /* the screen points it can let through, with the clips around it
                                           (X0 > X1 or Y0 > Y1: none) */
    int rect;                           /* they are those points exactly (it and the ones around it upright) */
    int upi;                            /* (clips[]) the clip around it: -1 none */
    const struct Clip *up;              /* the same */
    long runs;                          /* not rect, in clips[]: clip_runs[runs + 2 (Y - Y0)] .. [+ 1] the run of
                                           row Y through it and the clips around it (first > last: none). -1:
                                           each row is worked out where it is drawn */
} Clip;
static Clip *clips;                     /* px_compose: the clips met, made once a picture */
static int nclips, capclips;
static int *clip_runs;
static long nclip_runs, capclip_runs;

static int clip_init(Clip *c, const Dobj *g, const Mat *m) {
    /* g's clip, g drawn with m, without its screen box; 0: it lets nothing through (no way back, no blocks) */
    double l = g->cdx - g->cw / 2, t = g->cdy - g->ch / 2;
    if (!invert(m, &c->iv))
        return 0;
    c->bw = block(m->a, m->b);
    c->bh = block(m->c, m->d);
    c->cx = m->a * l + m->b * t + m->tx;
    c->cy = m->c * l + m->d * t + m->ty;
    c->mx = g->cdx;
    c->my = g->cdy;
    c->hw = g->cw / 2;
    c->hh = g->ch / 2;
    return isfinite(c->bw) && isfinite(c->bh) && c->bw > 0 && c->bh > 0 && isfinite(c->cx) && isfinite(c->cy)
           && c->hw > 0 && c->hh > 0;
}

static int clip_test(const Clip *c, double X, double Y, int k) {
    /* side k (0 left, 1 right, 2 top, 3 bottom) lets the screen point (X, Y) through: its block's center (the
       expressions of draw_rows), taken back */
    double xc = c->cx + (fast_floor((X - c->cx) / c->bw) + 0.5) * c->bw;
    double yc = c->cy + (fast_floor((Y - c->cy) / c->bh) + 0.5) * c->bh;
    double u, v;
    back(&c->iv, xc, yc, &u, &v);
    switch (k) {
    case 0: return u - c->mx >= -c->hw;
    case 1: return u - c->mx < c->hw;
    case 2: return v - c->my >= -c->hh;
    default: return v - c->my < c->hh;
    }
}

static int clip_holds(const Clip *c, double X, double Y) {
    /* the screen point (X, Y) shows through c (not looking at the clips around it) */
    return clip_test(c, X, Y, 0) && clip_test(c, X, Y, 1) && clip_test(c, X, Y, 2) && clip_test(c, X, Y, 3);
}

static int clip_run(const Clip *c, int along_x, double at, int k0, int k1, int64_t *lo, int64_t *hi) {
    /* lo .. hi cut to the points that sides k0 .. k1 let through: along_x, the columns of row at; else the rows
       of column at. 0: none */
    int k;
    for (k = k0; k <= k1; k++) {
        int64_t a = *lo, b = *hi;
        int ta, tb;
        if (a > b)
            return 0;
        ta = along_x ? clip_test(c, (double)a, at, k) : clip_test(c, at, (double)a, k);
        tb = along_x ? clip_test(c, (double)b, at, k) : clip_test(c, at, (double)b, k);
        if (ta && tb)
            continue;                           /* (turning at most once: all of them) */
        if (!ta && !tb)
            return 0;
        while (b - a > 1) {                     /* (a is on ta's side, b on the other) */
            int64_t mid = a + (b - a) / 2;
            int tm = along_x ? clip_test(c, (double)mid, at, k) : clip_test(c, at, (double)mid, k);
            if (tm == ta)
                a = mid;
            else
                b = mid;
        }
        if (ta)
            *hi = a;
        else
            *lo = b;
    }
    return *lo <= *hi;
}

static void clip_make(Clip *c, const Dobj *g, const Mat *m, const Clip *up) {
    /* g's clip, g drawn with m, in the clip up (NULL none): with its screen box */
    int64_t x0 = 0, x1 = px.w - 1, y0 = 0, y1 = px.h - 1;
    c->up = up;
    c->rect = 0;
    c->runs = -1;
    if (!clip_init(c, g, m)) {
        c->X0 = c->Y0 = 0;
        c->X1 = c->Y1 = -1;
        return;
    }
    if (c->iv.b == 0 && c->iv.c == 0) {         /* upright: u from X alone, v from Y alone */
        c->rect = up == NULL || up->rect;
        if (!clip_run(c, 1, 0, 0, 1, &x0, &x1) || !clip_run(c, 0, 0, 2, 3, &y0, &y1))
            x1 = x0 - 1;
    } else {                                    /* the box's corners, a block and a point more on each side */
        double xs[4], ys[4], lo, hi, mw = c->bw + 1, mh = c->bh + 1;
        int k;
        for (k = 0; k < 4; k++) {
            double u = c->mx + (k & 1 ? c->hw : -c->hw), v = c->my + (k & 2 ? c->hh : -c->hh);
            xs[k] = m->a * u + m->b * v + m->tx;
            ys[k] = m->c * u + m->d * v + m->ty;
        }
        lo = fmin(fmin(xs[0], xs[1]), fmin(xs[2], xs[3])) - mw;
        hi = fmax(fmax(xs[0], xs[1]), fmax(xs[2], xs[3])) + mw;
        if (lo > x0)                            /* (nan: the screen) */
            x0 = lo > (double)x1 ? x1 + 1 : (int64_t)fast_floor(lo);
        if (hi < x1)
            x1 = hi < (double)x0 ? x0 - 1 : (int64_t)fast_ceil(hi);
        lo = fmin(fmin(ys[0], ys[1]), fmin(ys[2], ys[3])) - mh;
        hi = fmax(fmax(ys[0], ys[1]), fmax(ys[2], ys[3])) + mh;
        if (lo > y0)
            y0 = lo > (double)y1 ? y1 + 1 : (int64_t)fast_floor(lo);
        if (hi < y1)
            y1 = hi < (double)y0 ? y0 - 1 : (int64_t)fast_ceil(hi);
    }
    if (up != NULL) {
        x0 = x0 > up->X0 ? x0 : up->X0;
        x1 = x1 < up->X1 ? x1 : up->X1;
        y0 = y0 > up->Y0 ? y0 : up->Y0;
        y1 = y1 < up->Y1 ? y1 : up->Y1;
    }
    c->X0 = (int)x0;
    c->X1 = (int)x1;
    c->Y0 = (int)y0;
    c->Y1 = (int)y1;
}

static int clip_empty(const Clip *c) { return c->X0 > c->X1 || c->Y0 > c->Y1; }

static int clip_part(Part *p, const Clip *c) {
    /* p's screen box cut to c's; 0: nothing left */
    if (p->X0 < c->X0)
        p->X0 = (int16_t)c->X0;
    if (p->X1 > c->X1)
        p->X1 = (int16_t)c->X1;
    if (p->Y0 < c->Y0)
        p->Y0 = (int16_t)c->Y0;
    if (p->Y1 > c->Y1)
        p->Y1 = (int16_t)c->Y1;
    return p->X0 <= p->X1 && p->Y0 <= p->Y1;
}

static int push_clip(const Dobj *g, const Mat *m, int upi) {
    /* (flatten) g's clip in clips[upi] (-1 none): its index, -1 for no memory (parts_short) */
    Clip *c;
    if (nclips == capclips) {
        int cap = capclips < 16 ? 16 : capclips * 2;
        Clip *nc = (Clip *)realloc(clips, (size_t)cap * sizeof(Clip));
        if (nc == NULL) {
            parts_short = 1;
            return -1;
        }
        clips = nc;
        capclips = cap;
    }
    c = &clips[nclips];
    clip_make(c, g, m, upi >= 0 ? &clips[upi] : NULL);
    c->upi = upi;
    if (!c->rect && !clip_empty(c)) {           /* each row's run, once: the parts in it only cut theirs to it */
        long n = 2 * (long)(c->Y1 - c->Y0 + 1), at = nclip_runs;
        int64_t Y, x0 = c->X1 + 1, x1 = c->X0 - 1, y0 = -1, y1 = -1;
        if (n > capclip_runs - nclip_runs) {
            long cap = capclip_runs < 1024 ? 1024 : capclip_runs;
            int *nr;
            while (cap - nclip_runs < n)
                cap *= 2;
            nr = (int *)realloc(clip_runs, (size_t)cap * sizeof(int));
            if (nr == NULL) {
                parts_short = 1;
                return -1;
            }
            clip_runs = nr;
            capclip_runs = cap;
        }
        for (Y = c->Y0; Y <= c->Y1; Y++) {
            int64_t lo = c->X0, hi = c->X1;
            if (!clip_run(c, 1, (double)Y, 0, 3, &lo, &hi))
                lo = hi + 1;
            else if (c->up != NULL && c->up->runs >= 0) {
                const int *r = clip_runs + c->up->runs + 2 * (Y - c->up->Y0);
                lo = lo > r[0] ? lo : r[0];
                hi = hi < r[1] ? hi : r[1];
            }
            if (lo > hi) {
                lo = 1;
                hi = 0;
            } else {                            /* (the box of the runs: the parts' boxes, cut to it) */
                x0 = lo < x0 ? lo : x0;
                x1 = hi > x1 ? hi : x1;
                y0 = y0 < 0 ? Y : y0;
                y1 = Y;
            }
            clip_runs[at + 2 * (Y - c->Y0)] = (int)lo;
            clip_runs[at + 2 * (Y - c->Y0) + 1] = (int)hi;
        }
        nclip_runs += n;
        c->runs = at + 2 * (y0 - c->Y0);        /* (rows y0 .. y1 of it) */
        c->X0 = (int)x0;
        c->X1 = (int)x1;
        c->Y0 = (int)(y0 < 0 ? 0 : y0);
        c->Y1 = (int)(y0 < 0 ? -1 : y1);
        if (y0 < 0)
            c->runs = -1;
    }
    return nclips++;
}

/* precomputed half-widths for unit-scale circles of radius 0..32 (initialized once before workers start) */
static uint8_t cspan[33][33];
static int cspan_ready;

static void cspan_init(void) {
    int r, aj;
    if (cspan_ready)
        return;
    for (r = 0; r <= 32; r++) {
        int rr = r * r + r;
        for (aj = 0; aj <= r; aj++) {
            int rem = rr - aj * aj, sp = 0;
            while ((sp + 1) * (sp + 1) <= rem)
                sp++;
            cspan[r][aj] = (uint8_t)sp;
        }
    }
    cspan_ready = 1;
}

static inline int64_t circle_span(int r, int aj) {
    if (r <= 32)
        return cspan[r][aj];
    {
        int64_t rem = (int64_t)r * r + r - (int64_t)aj * aj;
        int64_t sp = (int64_t)sqrt((double)rem);
        while ((sp + 1) * (sp + 1) <= rem)
            sp++;
        while (sp * sp > rem)
            sp--;
        return sp;
    }
}

static int room_cols(Scratch *s, size_t n) {
    if (n > s->cap) {
        double *a = (double *)realloc(s->colblock, n * sizeof(double)), *u, *v;
        uint32_t *b, *rn;
        if (a == NULL)
            return 0;
        s->colblock = a;
        u = (double *)realloc(s->colu, n * sizeof(double));
        if (u == NULL)
            return 0;
        s->colu = u;
        v = (double *)realloc(s->colv, n * sizeof(double));
        if (v == NULL)
            return 0;
        s->colv = v;
        b = (uint32_t *)realloc(s->rowcolor, n * sizeof(uint32_t));
        if (b == NULL)
            return 0;
        s->rowcolor = b;
        rn = (uint32_t *)realloc(s->rownorm, n * sizeof(uint32_t));
        if (rn == NULL)
            return 0;
        s->rownorm = rn;
        s->cap = n;
    }
    return 1;
}

static inline uint32_t shade_pixel(uint32_t p, uint32_t flash, uint32_t mul) {
    /* flash wins over the tint's color (keeps the point's and the tint's transparency); otherwise multiply ARGB */
    if ((p >> 24) == 0)
        return 0;
    if (flash != NOTINT)
        return flash_pixel(p, flash, mul);
    return px_mul_argb(p, mul);
}

static uint32_t sample_normal(const Part *p, double u, double v) {
    /* Screen-space packed normal + p->mat_id for part p at object coordinates (u, v).
       Called only inside lit groups when p->lit_norm_mode != PXL_NORM_NONE. */
    const Dobj *d = p->d;
    const PxLitExt *e = d->lit;
    double gi, gj, gw, gh;
    uint32_t local_n = PXL_FLAT_NORM;
    if (e == NULL)
        return PXL_PACK_NORM(0, 0, 127, p->mat_id);
    switch (d->kind) {
    case K_IMAGE:
    case K_SPRITE:
    case K_DOTMAP:
    case K_TEXT:
        gw = d->w;
        gh = d->h;
        gi = fast_floor(u + gw * 0.5);
        gj = fast_floor(v + gh * 0.5);
        break;
    case K_CIRCLE:
        gw = gh = 2.0 * d->r + 1.0;
        gi = fast_floor(u + d->r + 0.5);
        gj = fast_floor(v + d->r + 0.5);
        break;
    case K_RECT:
        gw = d->rw;
        gh = d->rh;
        gi = fast_floor(u + gw * 0.5);
        gj = fast_floor(v + gh * 0.5);
        break;
    case K_SHAPE:
        gw = d->gw;
        gh = d->gh;
        gi = fast_floor(u - d->ou);
        gj = fast_floor(v - d->ov);
        break;
    default:
        return PXL_PACK_NORM(0, 0, 127, p->mat_id);
    }
    if (!(gi >= 0 && gj >= 0 && gi < gw && gj < gh))
        return PXL_PACK_NORM(0, 0, 127, p->mat_id);
    if (p->lit_norm_mode == PXL_NORM_MAP && p->lit_nmap != NULL) {
        /* a map the frame's size covers the frame (px.normalFromBevel(obj) / normalFromHeight(obj) of a Sprite,
           ImageRegion or Image(sheet, n)); one the picture's size covers the whole sheet or atlas (an ImageSheet's
           map): read at the frame's place in it */
        const PxlNormalMap *nm = p->lit_nmap;
        int atlas = (d->kind == K_IMAGE || d->kind == K_SPRITE) && d->pic != NULL
                    && !(nm->w == d->w && nm->h == d->h) && nm->w == d->pic->w && nm->h == d->pic->h;
        int sx = (int)gi + (atlas ? d->rx : 0);
        int sy = (int)gj + (atlas ? d->ry : 0);
        if (sx >= 0 && sy >= 0 && sx < nm->w && sy < nm->h)
            local_n = nm->pix[(size_t)sy * (size_t)nm->w + (size_t)sx];
    } else if (p->lit_norm_mode == PXL_NORM_DOME) {
        local_n = pxl_sample_dome(gi, gj, gw, gh, d->kind == K_CIRCLE, e->norm_strength);
    } else if (p->lit_norm_mode == PXL_NORM_BEVEL) {
        if (p->lit_nmap != NULL) {
            const PxlNormalMap *nm = p->lit_nmap;
            int sx = (int)gi, sy = (int)gj;
            if (sx >= 0 && sy >= 0 && sx < nm->w && sy < nm->h)
                local_n = nm->pix[(size_t)sy * (size_t)nm->w + (size_t)sx];
        } else if (d->kind == K_CIRCLE) {
            local_n = pxl_sample_bevel_analytic(gi, gj, gw, gh, 0, 0.0, e->bevel_depth, e->norm_strength);
        } else if (d->kind == K_RECT) {
            local_n = pxl_sample_bevel_analytic(gi, gj, gw, gh, 1, 0.0, e->bevel_depth, e->norm_strength);
        } else if (d->kind == K_SHAPE && d->sub == S_ROUNDRECT) {
            /* the corner the shape is drawn with (default 20 %, at most half the shorter side) */
            local_n = pxl_sample_bevel_analytic(gi, gj, gw, gh, 2, corner_of(d), e->bevel_depth, e->norm_strength);
        }
    }
    return pxl_xform_normal(local_n, &p->nmat, p->mat_id);
}

static void ensure_bevel_cache(Dobj *d) {
    /* Main-thread pre-pass: build bevel_cache for non-analytic shapes/images/dotmaps when PXL_NORM_BEVEL is set */
    PxLitExt *e = d->lit;
    int w = 0, h = 0, y, x;
    uint8_t *mask;
    if (e == NULL || e->norm_mode != PXL_NORM_BEVEL)
        return;
    if (d->kind == K_CIRCLE || d->kind == K_RECT || (d->kind == K_SHAPE && d->sub == S_ROUNDRECT))
        return;                                 /* handled analytically */
    if (e->bevel_cache != NULL && e->bevel_gen == d->shape_gen
        && (d->kind != K_SPRITE || e->bevel_frame == d->frame))
        return;
    nmap_drop(e->bevel_cache);
    e->bevel_cache = NULL;
    if ((d->kind == K_IMAGE || d->kind == K_SPRITE) && d->pic != NULL && d->w > 0 && d->h > 0) {
        w = d->w;
        h = d->h;
        mask = (uint8_t *)malloc((size_t)w * (size_t)h);
        if (mask == NULL)
            return;
        for (y = 0; y < h; y++)
            for (x = 0; x < w; x++)
                mask[(size_t)y * (size_t)w + (size_t)x] =
                    (uint8_t)(d->pic->pix[((size_t)d->ry + (size_t)y) * (size_t)d->pic->w + (size_t)d->rx + (size_t)x] >> 24);
    } else if ((d->kind == K_DOTMAP || d->kind == K_TEXT) && d->pix != NULL && d->w > 0 && d->h > 0) {
        w = d->w;
        h = d->h;
        mask = (uint8_t *)malloc((size_t)w * (size_t)h);
        if (mask == NULL)
            return;
        for (y = 0; y < h; y++)
            for (x = 0; x < w; x++)
                mask[(size_t)y * (size_t)w + (size_t)x] =
                    (uint8_t)(d->pix[(size_t)y * (size_t)w + (size_t)x] >> 24);
    } else if (d->kind == K_SHAPE && d->cells != NULL && d->gw > 0 && d->gh > 0) {
        w = d->gw;
        h = d->gh;
        mask = (uint8_t *)malloc((size_t)w * (size_t)h);
        if (mask == NULL)
            return;
        for (y = 0; y < h; y++)
            for (x = 0; x < w; x++)
                mask[(size_t)y * (size_t)w + (size_t)x] = d->cells[(size_t)y * (size_t)w + (size_t)x] ? 255 : 0;
    } else
        return;
    e->bevel_cache = pxl_nmap_from_alpha_bevel(mask, w, h, e->bevel_depth, e->norm_strength);
    e->bevel_gen = d->shape_gen;
    e->bevel_frame = d->frame;
    free(mask);
}

static void collect_light(const Dobj *d, const Mat *m, double alpha, PxlLitGroup *lg) {
    const PxLitExt *e = d->lit;
    PxlLight *lt;
    double det, scale, intens, cr, cg, cb;
    if (e == NULL)
        return;
    lg->nlights_total++;
    intens = e->intensity * alpha;
    if (!(intens > 0.0 && isfinite(intens)))
        return;
    det = fabs(m->a * m->d - m->b * m->c);
    if (!(isfinite(det) && isfinite(m->a) && isfinite(m->c) && isfinite(m->tx) && isfinite(m->ty)))
        return;                                 /* (a transform gone to inf / nan lights nothing) */
    if (e->light_kind != PXL_LIGHT_DIR) {
        double r;
        if (!(det > 1e-12))
            return;                             /* scaled to 0: it reaches nothing */
        r = e->radius * sqrt(det);
        if (r > 125000.0)
            r = 125000.0;                       /* (the 28.4 cap on r4 below) */
        /* lighting no point of the screen: culled before it counts toward the cap */
        if (!(r > 0.0) || m->tx + r < 0.0 || m->tx - r > px.w || m->ty + r < 0.0 || m->ty - r > px.h)
            return;
    }
    if (lg->nlights >= PXL_MAX_LIGHTS)
        return;
    scale = det > 1e-12 ? sqrt(det) : 1.0;
    cr = ((double)((e->light_color >> 16) & 0xFFu) / 255.0) * intens * 256.0;
    cg = ((double)((e->light_color >> 8) & 0xFFu) / 255.0) * intens * 256.0;
    cb = ((double)(e->light_color & 0xFFu) / 255.0) * intens * 256.0;
    if (cr > 65535.0) cr = 65535.0;
    if (cg > 65535.0) cg = 65535.0;
    if (cb > 65535.0) cb = 65535.0;

    lt = &lg->lights[lg->nlights++];
    memset(lt, 0, sizeof *lt);
    lt->kind = e->light_kind;
    lt->cast_shadow = e->cast_shadow;
    lt->falloff = e->falloff;
    lt->mask = e->light_mask;
    lt->cr = (uint16_t)floor(cr + 0.5);
    lt->cg = (uint16_t)floor(cg + 0.5);
    lt->cb = (uint16_t)floor(cb + 0.5);
    lt->softness = e->light_kind == PXL_LIGHT_DIR ? e->softness : e->softness * scale;

    if (e->light_kind == PXL_LIGHT_DIR) {
        double dlen = hypot(m->a, m->c);
        double dx = dlen > 1e-9 ? m->a / dlen : 1.0;
        double dy = dlen > 1e-9 ? m->c / dlen : 0.0;
        double er = e->elevation * 3.14159265358979323846 / 180.0;
        double ce = cos(er), se = sin(er);
        double lx = -dx * ce, ly = -dy * ce, lz = se;
        double hlen = sqrt(lx * lx + ly * ly + (lz + 1.0) * (lz + 1.0));
        lt->dlx8 = (int32_t)floor(lx * 256.0 + 0.5);
        lt->dly8 = (int32_t)floor(ly * 256.0 + 0.5);
        lt->dlz8 = (int32_t)floor(lz * 256.0 + 0.5);
        lt->dhx8 = (int32_t)floor((lx / hlen) * 256.0 + 0.5);
        lt->dhy8 = (int32_t)floor((ly / hlen) * 256.0 + 0.5);
        lt->dhz8 = (int32_t)floor(((lz + 1.0) / hlen) * 256.0 + 0.5);
        lt->dir_cot_elev = e->elevation < 89.5 ? (ce / se) : 0.0;
    } else {
        double r = e->radius * scale;
        double h = e->height * scale;
        double r4 = floor(r * 16.0 + 0.5);
        double h4 = floor(h * 16.0 + 0.5);
        if (r4 > 2000000.0) r4 = 2000000.0;
        if (h4 > 2000000.0) h4 = 2000000.0;
        lt->x4 = (int32_t)floor(m->tx * 16.0 + 0.5);
        lt->y4 = (int32_t)floor(m->ty * 16.0 + 0.5);
        lt->z4 = (int32_t)h4;
        lt->r4 = (int32_t)r4;
        lt->r4_sq = (int64_t)lt->r4 * (int64_t)lt->r4;
        if (e->light_kind == PXL_LIGHT_SPOT) {
            double dlen = hypot(m->a, m->c);
            double dx = dlen > 1e-9 ? m->a / dlen : 1.0;
            double dy = dlen > 1e-9 ? m->c / dlen : 0.0;
            double ci = cos(e->inner_cone * 0.5 * 3.14159265358979323846 / 180.0);
            double co = cos(e->outer_cone * 0.5 * 3.14159265358979323846 / 180.0);
            lt->sdx8 = (int32_t)floor(dx * 256.0 + 0.5);
            lt->sdy8 = (int32_t)floor(dy * 256.0 + 0.5);
            lt->cos_in8 = (int32_t)floor(ci * 256.0 + 0.5);
            lt->cos_out8 = (int32_t)floor(co * 256.0 + 0.5);
            if (e->outer_cone >= 360.0)
                lt->cos_out8 = -257;            /* a full turn: no seam straight behind it (cos_a >= -256) */
            if (lt->cos_in8 <= lt->cos_out8)
                lt->cos_in8 = lt->cos_out8 + 1;
        }
    }
}

static void collect_occluder(const Dobj *d, const Mat *m, PxlLitGroup *lg) {
    const PxLitExt *e = d->lit;
    PxlOcc *oc;
    double det, scale, ma = m->a, mb = m->b, mc = m->c, md = m->d, tx = m->tx, ty = m->ty;
    if (e == NULL || !e->occ_enabled || e->occ_opacity == 0)
        return;
    lg->noccs_total++;
    det = fabs(ma * md - mb * mc);
    if (!(det > 1e-12 && isfinite(det) && isfinite(ma) && isfinite(mb) && isfinite(mc) && isfinite(md)
          && isfinite(tx) && isfinite(ty)))
        return;                                 /* (scaled to 0, or a transform gone to inf / nan) */
    scale = sqrt(det);
    oc = pxl_litgroup_occ_slot(lg);             /* (NULL: PXL_MAX_OCCS reached, or no memory) */
    if (oc == NULL)
        return;
    oc->self_shadow = e->occ_self_shadow;
    oc->opacity = e->occ_opacity;
    oc->mask = e->occ_mask;
    oc->height = e->occ_height * scale;

    if (d->kind == K_OCCLUDER && e->occ_shape == PXL_OCC_SEGMENTS) {
        int nsegs = e->occ_npts / 2, k, added = 0;
        if (nsegs <= 0 || e->occ_pts == NULL)
            return;
        if (lg->nsegs + nsegs > lg->capsegs) {
            int ncap = lg->capsegs ? lg->capsegs * 2 : 128;
            PxlSeg *ns;
            while (ncap < lg->nsegs + nsegs)
                ncap *= 2;
            ns = (PxlSeg *)realloc(lg->segs, (size_t)ncap * sizeof(PxlSeg));
            if (ns == NULL)
                return;
            lg->segs = ns;
            lg->capsegs = ncap;
        }
        oc->shape = PXL_OCC_SEGMENTS;
        /* a mirroring transform turns the segments' outward side over */
        oc->one_sided = e->occ_one_sided;
        oc->seg_first = lg->nsegs;
        for (k = 0; k < nsegs; k++) {
            double x0 = e->occ_pts[k * 4 + 0], y0 = e->occ_pts[k * 4 + 1];
            double x1 = e->occ_pts[k * 4 + 2], y1 = e->occ_pts[k * 4 + 3];
            double sx0 = ma * x0 + mb * y0 + tx, sy0 = mc * x0 + md * y0 + ty;
            double sx1 = ma * x1 + mb * y1 + tx, sy1 = mc * x1 + md * y1 + ty;
            if (hypot(sx1 - sx0, sy1 - sy0) < 0.25)
                continue;
            if (oc->one_sided && ma * md - mb * mc < 0.0) {
                double t = sx0;
                sx0 = sx1;
                sx1 = t;
                t = sy0;
                sy0 = sy1;
                sy1 = t;
            }
            lg->segs[lg->nsegs].x0 = sx0;
            lg->segs[lg->nsegs].y0 = sy0;
            lg->segs[lg->nsegs].x1 = sx1;
            lg->segs[lg->nsegs].y1 = sy1;
            lg->nsegs++;
            if (added == 0) {
                oc->bx0 = sx0 < sx1 ? sx0 : sx1;
                oc->bx1 = sx0 > sx1 ? sx0 : sx1;
                oc->by0 = sy0 < sy1 ? sy0 : sy1;
                oc->by1 = sy0 > sy1 ? sy0 : sy1;
            } else {
                if (sx0 < oc->bx0) oc->bx0 = sx0;
                if (sx1 < oc->bx0) oc->bx0 = sx1;
                if (sx0 > oc->bx1) oc->bx1 = sx0;
                if (sx1 > oc->bx1) oc->bx1 = sx1;
                if (sy0 < oc->by0) oc->by0 = sy0;
                if (sy1 < oc->by0) oc->by0 = sy1;
                if (sy0 > oc->by1) oc->by1 = sy0;
                if (sy1 > oc->by1) oc->by1 = sy1;
            }
            added++;
        }
        if (added == 0)
            return;
        oc->seg_count = added;
        lg->noccs++;
        return;
    }

    /* Circle (exact when uniform scale; 12-gon hull when non-uniformly scaled into ellipse) */
    if ((d->kind == K_OCCLUDER && e->occ_shape == PXL_OCC_CIRCLE) || d->kind == K_CIRCLE) {
        double r = d->kind == K_OCCLUDER ? e->occ_r : (double)d->r + 0.5;
        double ox = 0.0, oy = 0.0;
        double sx = hypot(ma, mc), sy = hypot(mb, md);
        if (d->kind == K_CIRCLE) {
            double w, h;
            size_of(d, &w, &h);
            ox = d->ax == 0.5 ? 0.0 : (d->ax - 0.5) * w;
            oy = d->ay == 0.5 ? 0.0 : (d->ay - 0.5) * h;
        }
        if (fabs(sx - sy) <= 1e-4 * sx && fabs(ma * mb + mc * md) <= 1e-4 * sx * sy) {
            double cx = tx - (ma * ox + mb * oy), cy = ty - (mc * ox + md * oy);
            double sr = r * sx;
            if (sr < 0.5)
                return;
            oc->shape = PXL_OCC_CIRCLE;
            oc->cx = cx;
            oc->cy = cy;
            oc->cr = sr;
            oc->bx0 = cx - sr;
            oc->bx1 = cx + sr;
            oc->by0 = cy - sr;
            oc->by1 = cy + sr;
            lg->noccs++;
            return;
        }
        {
            double pts[24];
            int k, nh;
            for (k = 0; k < 12; k++) {
                double ang = k * (3.14159265358979323846 / 6.0);
                double ux = cos(ang) * r - ox, uy = sin(ang) * r - oy;
                pts[2 * k] = ma * ux + mb * uy + tx;
                pts[2 * k + 1] = mc * ux + md * uy + ty;
            }
            nh = pxl_convex_hull(pts, 12, oc->vx, oc->vy);
            if (nh < 3)
                return;
            oc->shape = PXL_OCC_POLY;
            oc->nverts = nh;
        }
    } else if (d->kind == K_OCCLUDER && e->occ_shape == PXL_OCC_POLY) {
        double *pts;
        int k, nh;
        if (e->occ_npts < 3 || e->occ_pts == NULL)
            return;
        pts = (double *)malloc((size_t)e->occ_npts * 2 * sizeof(double));
        if (pts == NULL)
            return;
        for (k = 0; k < e->occ_npts; k++) {
            double ux = e->occ_pts[2 * k], uy = e->occ_pts[2 * k + 1];
            pts[2 * k] = ma * ux + mb * uy + tx;
            pts[2 * k + 1] = mc * ux + md * uy + ty;
        }
        nh = pxl_convex_hull(pts, e->occ_npts, oc->vx, oc->vy);
        free(pts);
        if (nh < 3)
            return;
        oc->shape = PXL_OCC_POLY;
        oc->nverts = nh;
    } else if (d->kind == K_SHAPE) {
        int n = make_points(d, NULL), k, nh;
        double *pts, w, h, ox, oy;
        if (n < 3)
            return;
        pts = (double *)malloc((size_t)n * 2 * sizeof(double));
        if (pts == NULL)
            return;
        make_points(d, pts);
        size_of(d, &w, &h);
        ox = d->ax == 0.5 ? 0.0 : (d->ax - 0.5) * w;
        oy = d->ay == 0.5 ? 0.0 : (d->ay - 0.5) * h;
        {
            /* the drawn grid is centered on the points' bounding box (pxs_raster), not on their origin: a
               pentagon's or a star's box center is off 0, and the shadow must start where the shape shows */
            double bx = pts[0], ex = pts[0], by = pts[1], ey = pts[1];
            for (k = 1; k < n; k++) {
                if (pts[2 * k] < bx) bx = pts[2 * k];
                if (pts[2 * k] > ex) ex = pts[2 * k];
                if (pts[2 * k + 1] < by) by = pts[2 * k + 1];
                if (pts[2 * k + 1] > ey) ey = pts[2 * k + 1];
            }
            ox += (bx + ex) / 2.0;
            oy += (by + ey) / 2.0;
        }
        for (k = 0; k < n; k++) {
            double ux = pts[2 * k] - ox, uy = pts[2 * k + 1] - oy;
            pts[2 * k] = ma * ux + mb * uy + tx;
            pts[2 * k + 1] = mc * ux + md * uy + ty;
        }
        nh = pxl_convex_hull(pts, n, oc->vx, oc->vy);
        free(pts);
        if (nh < 3)
            return;
        oc->shape = PXL_OCC_POLY;
        oc->nverts = nh;
    } else {
        /* K_OCCLUDER box, or Rect / Image / Sprite / DotMap / Text OBB */
        double w, h, ox = 0.0, oy = 0.0, hw, hh;
        double pts[8];
        int k, nh;
        if (d->kind == K_OCCLUDER) {
            w = e->occ_w;
            h = e->occ_h;
        } else {
            size_of(d, &w, &h);
            ox = d->ax == 0.5 ? 0.0 : (d->ax - 0.5) * w;
            oy = d->ay == 0.5 ? 0.0 : (d->ay - 0.5) * h;
        }
        if (!(w > 0.0 && h > 0.0))
            return;
        hw = w * 0.5;
        hh = h * 0.5;
        for (k = 0; k < 4; k++) {
            double ux = (k == 0 || k == 3 ? -hw : hw) - ox;
            double uy = (k < 2 ? -hh : hh) - oy;
            pts[2 * k] = ma * ux + mb * uy + tx;
            pts[2 * k + 1] = mc * ux + md * uy + ty;
        }
        nh = pxl_convex_hull(pts, 4, oc->vx, oc->vy);
        if (nh < 3)
            return;
        oc->shape = PXL_OCC_POLY;
        oc->nverts = nh;
    }
    /* Compute AABB of normalized convex polygon occluder */
    {
        int k;
        oc->bx0 = oc->bx1 = oc->vx[0];
        oc->by0 = oc->by1 = oc->vy[0];
        for (k = 1; k < oc->nverts; k++) {
            if (oc->vx[k] < oc->bx0) oc->bx0 = oc->vx[k];
            if (oc->vx[k] > oc->bx1) oc->bx1 = oc->vx[k];
            if (oc->vy[k] < oc->by0) oc->by0 = oc->vy[k];
            if (oc->vy[k] > oc->by1) oc->by1 = oc->vy[k];
        }
    }
    lg->noccs++;
}

static void part_fill_normal(const Dobj *d, double ma, double mb, double mc, double md, Part *p) {
    if (d->lit != NULL && d->lit->norm_mode != PXL_NORM_NONE) {
        p->lit_norm_mode = d->lit->norm_mode;
        p->lit_nmap = d->lit->norm_mode == PXL_NORM_MAP ? d->lit->nmap
                      : d->lit->norm_mode == PXL_NORM_BEVEL ? d->lit->bevel_cache
                      : NULL;
        pxl_norm_mat_from_2x2(ma, mb, mc, md, &p->nmat);
    } else {
        p->lit_norm_mode = PXL_NORM_NONE;
        p->lit_nmap = NULL;
    }
}

static int place_at(const Dobj *d, const Mat *m, double ox, double oy, double alpha, uint32_t flash, uint32_t mul,
                    Part *p) {
    /* the object's part (1), or nothing to draw (0). m maps the object's own coordinates, whose (0, 0) is its
       anchor, (ox, oy) from its center: kept apart from m (not m times a move), so that the grid's corner,
       ou - ox from the anchor, is exact (anchor 0: the corner is m's (tx, ty) itself, whatever the scale) */
    double ma = m->a, mb = m->b, mc = m->c, md = m->d, mtx = m->tx, mty = m->ty;
    double hw, hh, x0, x1, y0, y1, bw, bh, ou, ov, cx, cy;
    if (alpha <= 0 || (mul >> 24) == 0 || !invert(m, &p->iv))
        return 0;                               /* (a scale of 0, nan, infinity: nothing to see) */
    bw = block(ma, mb);
    bh = block(mc, md);
    if (!(isfinite(bw) && isfinite(bh) && bw > 0 && bh > 0))
        return 0;
    if (d->kind == K_CIRCLE && d->grad == NULL && d->tint_grad == NULL
        && (d->lit == NULL || d->lit->norm_mode != PXL_NORM_MAP)
        && !(mb == 0 && mc == 0 && ma > 0 && md > 0)
        && fabs(bw - bh) <= 1e-9 * bw && fabs(ma * mc + mb * md) <= 1e-9 * bw * bh) {
        /* a circle turned (the same scale on both axes): the same circle, its point grid upright. So it
           keeps its shape while it turns, also in a turning group (not when gradient is active) */
        double det;
        mtx = ox == 0 && oy == 0 ? mtx : mtx - (ma * ox + mb * oy);    /* its center */
        mty = ox == 0 && oy == 0 ? mty : mty - (mc * ox + md * oy);
        if (!(isfinite(mtx) && isfinite(mty)))
            return 0;
        det = bw * bw;
        if (det == 0 || !isfinite(det))
            return 0;
        p->iv.a = p->iv.d = bw / det;
        p->iv.b = p->iv.c = 0;
        p->iv.tx = mtx;
        p->iv.ty = mty;
        if (!isfinite(p->iv.a))
            return 0;
        ma = md = bw;
        mb = mc = 0;
        bh = bw;
        ox = oy = 0;
    }
    grid_corner(d, &ou, &ov);
    cx = ma * (ou - ox) + mb * (ov - oy) + mtx;
    cy = mc * (ou - ox) + md * (ov - oy) + mty;
    if (!(isfinite(cx) && isfinite(cy)))
        return 0;
    extent(d, &hw, &hh);
    if (mb == 0 && mc == 0) {
        double xa = ma * (-hw - ox) + mtx, xb = ma * (hw - ox) + mtx;
        double ya = md * (-hh - oy) + mty, yb = md * (hh - oy) + mty;
        x0 = xa < xb ? xa : xb;
        x1 = xa > xb ? xa : xb;
        y0 = ya < yb ? ya : yb;
        y1 = ya > yb ? ya : yb;
    } else {
        double xs[4], ys[4];
        int k;
        for (k = 0; k < 4; k++) {
            double u = (k & 1 ? hw : -hw) - ox, v = (k & 2 ? hh : -hh) - oy;
            xs[k] = ma * u + mb * v + mtx;
            ys[k] = mc * u + md * v + mty;
        }
        x0 = x1 = xs[0];
        y0 = y1 = ys[0];
        for (k = 1; k < 4; k++) {
            x0 = xs[k] < x0 ? xs[k] : x0;
            x1 = xs[k] > x1 ? xs[k] : x1;
            y0 = ys[k] < y0 ? ys[k] : y0;
            y1 = ys[k] > y1 ? ys[k] : y1;
        }
    }
    if (x1 < 0 || y1 < 0 || x0 >= px.w || y0 >= px.h)
        return 0;
    p->d = d;
    p->op = OP_DRAW;
    p->blend = d->blend;
    p->ox = ox;
    p->oy = oy;
    p->alpha = alpha;
    p->flash = flash;
    p->mul = mul;
    grad_prepare(d, d->grad, &p->fev);
    grad_prepare(d, d->tint_grad, &p->tev);
    p->bw = bw;
    p->bh = bh;
    p->cx = cx;
    p->cy = cy;
    p->X0 = (int16_t)(x0 < 0 ? 0 : (int64_t)fast_floor(x0));
    p->X1 = (int16_t)(x1 > px.w - 1 ? px.w - 1 : (int64_t)fast_ceil(x1));
    p->Y0 = (int16_t)(y0 < 0 ? 0 : (int64_t)fast_floor(y0));
    p->Y1 = (int16_t)(y1 > px.h - 1 ? px.h - 1 : (int64_t)fast_ceil(y1));
    part_fill_normal(d, ma, mb, mc, md, p);
    return 1;
}

static int place(const Dobj *d, const Mat *m, double alpha, uint32_t flash, uint32_t mul, Part *p) {
    /* with its anchor: 0.5 adds nothing, so the picture is the one before anchors, bit for bit */
    double w, h, ox, oy;
    size_of(d, &w, &h);
    ox = d->ax == 0.5 ? 0 : (d->ax - 0.5) * w;
    oy = d->ay == 0.5 ? 0 : (d->ay - 0.5) * h;
    if (!(isfinite(ox) && isfinite(oy)))
        return 0;                               /* (an anchor so far that it is past the numbers) */
    return place_at(d, m, ox, oy, alpha, flash, mul, p);
}

/* ---------------------------------------------------------------- removeWhenOut (규격.md 5장) */

typedef struct Box {                    /* a screen box; has 0: none yet */
    double x0, y0, x1, y1;
    int has;
} Box;

static void box_point(Box *b, double X, double Y) {
    if (!b->has) {
        b->x0 = b->x1 = X;
        b->y0 = b->y1 = Y;
        b->has = 1;
        return;
    }
    b->x0 = X < b->x0 ? X : b->x0;
    b->x1 = X > b->x1 ? X : b->x1;
    b->y0 = Y < b->y0 ? Y : b->y0;
    b->y1 = Y > b->y1 ? Y : b->y1;
}

static void box_rect(Box *b, const Mat *m, double u0, double v0, double u1, double v1) {
    /* the rectangle u0 .. u1 x v0 .. v1 of the coordinates m maps: its four corners */
    int k;
    for (k = 0; k < 4; k++) {
        double u = k & 1 ? u1 : u0, v = k & 2 ? v1 : v0;
        box_point(b, m->a * u + m->b * v + m->tx, m->c * u + m->d * v + m->ty);
    }
}

static void box_cut(Box *b, const Box *c) {
    /* b cut to c (c->has 0: nothing to cut by); nothing left: b->has 0 */
    if (!b->has || !c->has)
        return;
    b->x0 = c->x0 > b->x0 ? c->x0 : b->x0;
    b->x1 = c->x1 < b->x1 ? c->x1 : b->x1;
    b->y0 = c->y0 > b->y0 ? c->y0 : b->y0;
    b->y1 = c->y1 < b->y1 ? c->y1 : b->y1;
    if (!(b->x0 <= b->x1 && b->y0 <= b->y1))
        b->has = 0;
}

static int box_meets(const Box *b, const Box *r) {
    /* b reaches into the region r (r's right and bottom edges not in it, as the screen's) */
    return !(b->x1 < r->x0 || b->y1 < r->y0 || b->x0 >= r->x1 || b->y0 >= r->y1);
}

static int part_in(const Dobj *d, const Mat *pm, const Box *clip, const Box *r, int *any) {
    /* 1 when some part of d reaches into r: each object's screen box (the one place() culls with: its size a
       point more on each side, from its anchor) on its own, so that children gone out on two sides are out.
       pm: its parent's transform (NULL none); clip: the box of the clips of the groups it is in, from the
       watched object down (has 0: none). *any: set when some part of it is drawn somewhere. A group: its
       children; its clip cuts them. Hidden or not, whatever its alpha: where it is */
    Mat l = local(d), m = pm != NULL ? times(pm, &l) : l;
    Box b = {0, 0, 0, 0, 0};
    if (d->kind == K_LIGHT || d->kind == K_OCCLUDER)
        return 0;
    if (d->kind == K_GROUP) {
        Box c = *clip;
        int k;
        if (d->has_clip) {
            Box cb = {0, 0, 0, 0, 0};
            box_rect(&cb, &m, d->cdx - d->cw / 2, d->cdy - d->ch / 2, d->cdx + d->cw / 2, d->cdy + d->ch / 2);
            if (c.has)
                box_cut(&c, &cb);
            else
                c = cb;
            if (!c.has)
                return 0;                       /* (its clip shows none of its children) */
        }
        for (k = 0; k < d->kids.n; k++)
            if (part_in(d->kids.items[k], &m, &c, r, any))
                return 1;
        return 0;
    } else {
        double w, h, ox, oy, hw, hh, s;
        size_of(d, &w, &h);
        ox = (d->ax - 0.5) * w;
        oy = (d->ay - 0.5) * h;
        extent(d, &hw, &hh);
        s = sqrt(m.a * m.a + m.c * m.c);
        if (d->kind == K_CIRCLE && fabs(s - sqrt(m.b * m.b + m.d * m.d)) <= 1e-9 * s
            && fabs(m.a * m.b + m.c * m.d) <= 1e-9 * s * s) {
            /* a circle turned (the same scale on both axes): drawn upright about its center (place_at) */
            double X = m.tx - (m.a * ox + m.b * oy), Y = m.ty - (m.c * ox + m.d * oy);
            box_point(&b, X - s * hw, Y - s * hh);
            box_point(&b, X + s * hw, Y + s * hh);
        } else
            box_rect(&b, &m, -hw - ox, -hh - oy, hw - ox, hh - oy);
        box_cut(&b, clip);
        if (!b.has)
            return 0;                           /* (outside its groups' clips: not drawn) */
        *any = 1;
        return box_meets(&b, r);
    }
}

static Mat plain_world(const Dobj *d) {
    /* world(d) without its scene's transition: removeWhenOut looks at the scene where it stays */
    Mat l = local(d);
    if (d->parent != NULL) {
        Mat p = plain_world(d->parent);
        return times(&p, &l);
    }
    return l;
}

static int is_out(const Dobj *d, double g) {
    /* no part of d reaches into the screen grown by g on each side. When nothing of it is drawn (a group with
       no children, or none its clips show): the point of its (0, 0) */
    Box r, none = {0, 0, 0, 0, 0}, p = {0, 0, 0, 0, 0};
    int any = 0;
    r.x0 = -g;
    r.y0 = -g;
    r.x1 = px.w + g;
    r.y1 = px.h + g;
    r.has = 1;
    if (d->parent != NULL) {
        Mat pm = plain_world(d->parent);
        if (part_in(d, &pm, &none, &r, &any))
            return 0;
    } else if (part_in(d, NULL, &none, &r, &any))
        return 0;
    if (any)
        return 1;
    {
        Mat m = plain_world(d);
        box_point(&p, m.tx, m.ty);
    }
    return !box_meets(&p, &r);
}

void px_remove_outs(sf_State *S) {
    /* the frame's last step (after px_scenes, before the drawing): removeWhenOut's objects in a shown scene or
       layer with no part in the screen grown by their margin, removed in the order they asked. Those out are
       found first; then removed, the references let go after (a group's child may be among them) */
    int k, n = 0;
    for (k = 0; k < nwatches; k++) {
        Dobj *d = watches[k].d;
        if (scene_of(d)->shown && is_out(d, watches[k].margin))
            outs[n++] = d;
    }
    if (n == 0)
        return;
    state = S;
    in_phase = 1;
    for (k = 0; k < n; k++)
        take_off(outs[k]);                      /* (one gone already with its group: nothing) */
    after_phase(S);
}

static int place_item(const DrawItem *it, Part *p) {
    const Dobj *d = it->d;
    int pi = it->parent;
    if (d->kind == K_CIRCLE && d->grad == NULL && d->tint_grad == NULL
        && (d->lit == NULL || d->lit->norm_mode != PXL_NORM_MAP)
        && d->ax == 0.5 && d->ay == 0.5
        && d->wave == NULL && d->sx == 1.0 && d->sy == 1.0 && isfinite(d->rot) && (pi < 0 || collect_trans[pi])) {
        /* unit-scale centered circle (top-level or in a pure-translation group): upright regardless of rot */
        double tx = pi < 0 ? d->x : d->x + collect_mats[pi].tx;
        double ty = pi < 0 ? d->y : d->y + collect_mats[pi].ty;
        double ou, cx, cy, hw, x0, x1, y0, y1;
        if (!(it->alpha > 0 && isfinite(tx) && isfinite(ty)) || (it->mul >> 24) == 0)
            return 0;
        ou = -(d->r + 0.5);
        cx = ou + tx;
        cy = ou + ty;
        if (!(isfinite(cx) && isfinite(cy)))
            return 0;
        hw = d->r + 1.5;
        x0 = tx - hw;
        x1 = tx + hw;
        y0 = ty - hw;
        y1 = ty + hw;
        if (x1 < 0 || y1 < 0 || x0 >= px.w || y0 >= px.h)
            return 0;
        p->d = d;
        p->op = OP_DRAW;
        p->blend = d->blend;
        p->iv.a = 1;
        p->iv.b = 0;
        p->iv.c = 0;
        p->iv.d = 1;
        p->iv.tx = tx;
        p->iv.ty = ty;
        p->ox = 0;
        p->oy = 0;
        p->alpha = it->alpha;
        p->flash = it->flash;
        p->mul = it->mul;
        p->fev.a = p->fev.b = p->fev.c = 0.0;
        p->tev.a = p->tev.b = p->tev.c = 0.0;
        p->bw = 1;
        p->bh = 1;
        p->cx = cx;
        p->cy = cy;
        p->X0 = (int16_t)(x0 < 0 ? 0 : (int64_t)fast_floor(x0));
        p->X1 = (int16_t)(x1 > px.w - 1 ? px.w - 1 : (int64_t)fast_ceil(x1));
        p->Y0 = (int16_t)(y0 < 0 ? 0 : (int64_t)fast_floor(y0));
        p->Y1 = (int16_t)(y1 > px.h - 1 ? px.h - 1 : (int64_t)fast_ceil(y1));
        part_fill_normal(d, 1.0, 0.0, 0.0, 1.0, p);
        return 1;
    }
    {
        Mat lm = local(d), m = pi >= 0 ? times(&collect_mats[pi], &lm) : lm;
        return place(d, &m, it->alpha, it->flash, it->mul, p);
    }
}

static inline void fill_span(uint32_t *row, int64_t x0, int64_t x1, uint32_t rgb, double a, int opaque) {
    int64_t x;
    if (x0 > x1)
        return;
    if (opaque) {
        for (x = x0; x <= x1; x++)
            row[x] = rgb;
    } else {
        double ia = 1.0 - a;
        double sr = ((rgb >> 16) & 0xFF) * a;
        double sg = ((rgb >> 8) & 0xFF) * a;
        double sb = (rgb & 0xFF) * a;
        for (x = x0; x <= x1; x++) {
            uint32_t o = row[x];
            uint32_t rr = (uint32_t)((sr + ((o >> 16) & 0xFF) * ia) + 0.5);
            uint32_t gg = (uint32_t)((sg + ((o >> 8) & 0xFF) * ia) + 0.5);
            uint32_t bb = (uint32_t)((sb + (o & 0xFF) * ia) + 0.5);
            row[x] = (rr << 16) | (gg << 8) | bb;
        }
    }
}

static inline int rect_hit_x(const Part *p, int rw, int64_t X) {
    double bx = fast_floor(((double)X - p->cx) / p->bw);
    double u = p->iv.a * (p->cx + (bx + 0.5) * p->bw - p->iv.tx);
    double i = fast_floor(u + p->ox + rw / 2.0);
    return i >= 0 && i < rw;
}

static inline int rect_hit_y(const Part *p, int rh, int64_t Y) {
    double by = fast_floor(((double)Y - p->cy) / p->bh);
    double v = p->iv.d * (p->cy + (by + 0.5) * p->bh - p->iv.ty);
    double j = fast_floor(v + p->oy + rh / 2.0);
    return j >= 0 && j < rh;
}

static inline int64_t clamp_i64(double v, int64_t lo, int64_t hi) {
    /* clamp in double before converting to int64_t (huge finite scales would overflow int64_t otherwise) */
    if (v <= (double)lo)
        return lo;
    if (v >= (double)hi)
        return hi;
    return (int64_t)v;
}

/* An upright image and its normal map share one pixel grid. For a power-of-two
   enlargement S, floor((X-cx)/S) == (X-ceil(cx)) >> log2(S) inside the image.
   As in the unit-scale RGB path, fall back near fractional grid boundaries. */
static int draw_lit_image(const Surf *surf, const Part *p, int64_t y0, int64_t y1) {
    const Dobj *d = p->d;
    const PxlNormalMap *nm = p->lit_nmap;
    const uint32_t *pixels, *normals = NULL;
    int stride, shift, x0 = p->X0, x1 = p->X1, left, top, y;
    uint32_t mat = (uint32_t)p->mat_id << 24;
    double fx, fy;
    if (d->kind != K_IMAGE && d->kind != K_SPRITE && d->kind != K_DOTMAP)
        return 0;
    if (p->bw != p->bh || p->iv.b != 0 || p->iv.c != 0 || p->iv.a != p->iv.d
        || p->flash != NOTINT || p->mul != 0xFFFFFFFFu || diag_plain)
        return 0;
    if (p->bw == 1.0 && p->iv.a == 1.0)
        shift = 0;
    else if (p->bw == 2.0 && p->iv.a == 0.5)
        shift = 1;
    else if (p->bw == 4.0 && p->iv.a == 0.25)
        shift = 2;
    else
        return 0;
    if (!(fabs(p->cx) < 1e6 && fabs(p->cy) < 1e6 && fabs(p->iv.tx) < 1e6 && fabs(p->iv.ty) < 1e6
          && fabs(p->ox) < 1e6 && fabs(p->oy) < 1e6))
        return 0;
    fx = p->cx - fast_floor(p->cx);
    fy = p->cy - fast_floor(p->cy);
    if ((fx != 0 && (fx <= 1e-9 || fx >= 1.0 - 1e-9)) || (fy != 0 && (fy <= 1e-9 || fy >= 1.0 - 1e-9)))
        return 0;
    left = (int)fast_ceil(p->cx);
    top = (int)fast_ceil(p->cy);
    if (x0 < left) x0 = left;
    if (y0 < top) y0 = top;
    if (x1 >= left + (d->w << shift)) x1 = left + (d->w << shift) - 1;
    if (y1 >= top + (d->h << shift)) y1 = top + (d->h << shift) - 1;
    if (x0 > x1 || y0 > y1)
        return 1;
    if (d->kind == K_DOTMAP) {
        pixels = d->pix;
        stride = d->w;
        if (!pixels) return 0;
    } else {
        if (!d->pic) return 0;
        stride = d->pic->w;
        pixels = d->pic->pix + (size_t)d->ry * stride + d->rx;
    }
    if (p->lit_norm_mode != PXL_NORM_NONE) {
        const PxlNormMat *m = &p->nmat;
        if (p->lit_norm_mode != PXL_NORM_MAP || !nm || !m->uniform || m->m00 != 256 || m->m11 != 256
            || m->m01 != 0 || m->m10 != 0)
            return 0;
        /* Packed normals are already decoded, Y-adjusted and clamped by the map loader. */
        if (nm->w == d->w && nm->h == d->h)
            normals = nm->pix;
        else if (d->pic && nm->w == d->pic->w && nm->h == d->pic->h)
            normals = nm->pix + (size_t)d->ry * nm->w + d->rx;
        else
            return 0;
    }
    for (y = (int)y0; y <= y1; y++) {
        size_t j = (size_t)((y - top) >> shift), off = (size_t)(y - surf->y0) * px.w;
        const uint32_t *src = pixels + j * stride;
        const uint32_t *ns = normals ? normals + j * nm->w : NULL;
        uint32_t *row = ROWP(surf, y), *nr = surf->litbuf->normal + off;
        uint32_t *er = surf->lit_lg->has_emissive_blend ? surf->litbuf->emissive + off : NULL;
        int x;
        for (x = x0; x <= x1; x++) {
            int i = (x - left) >> shift;
            uint32_t q = src[i];
            if ((q >> 24) == 255u && p->alpha == 1.0) {
                row[x] = q;
            } else {
                double ea;
                if (!(q >> 24)) continue;
                ea = p->alpha * (double)(q >> 24) / 255.0;
                put_px(surf, &row[x], q, ea, BLEND_NORMAL);
                if (ea < 128.0 / 255.0) continue;
            }
            nr[x] = mat | (ns ? (ns[i] & 0xFFFFFFu) : PXL_FLAT_NORM);
            if (er) er[x] = 0;
        }
    }
    return 1;
}

static void draw_rows(const Surf *surf, const Part *p, int64_t ylo, int64_t yhi, Scratch *s) {
    /* the part's screen rows ylo .. yhi onto surf (screen or isolated band layer) */
    const Dobj *d = p->d;
    const Inv *iv = &p->iv;
    double bw = p->bw, bh = p->bh, cx = p->cx, cy = p->cy, alpha = p->alpha, lastby;
    uint32_t flash = p->flash, mul = p->mul;
    int normal_rgb = !surf->layer && p->blend == BLEND_NORMAL;
    int no_grad = d->grad == NULL && d->tint_grad == NULL;
    int64_t X0 = p->X0, X1 = p->X1, Y0 = p->Y0 > ylo ? p->Y0 : ylo, Y1 = p->Y1 < yhi ? p->Y1 : yhi, X, Y;
    size_t i, nx;
    if (Y0 > Y1)
        return;
    if (surf->lit_active && p->blend == BLEND_NORMAL && no_grad && draw_lit_image(surf, p, Y0, Y1))
        return;

    /* Fast path 1: axis-aligned solid Rect without visible outline (normal RGB, no fill/tint gradient) */
    if (normal_rgb && no_grad && d->kind == K_RECT && !(d->line.set && (d->line.argb >> 24)) && iv->b == 0 && iv->c == 0) {
        double ex0, ex1, ey0, ey1, a;
        int64_t fx0, fx1, fy0, fy1;
        uint32_t fargb, rgb, fa;
        int opaque;
        if (!d->fill.set || d->rw <= 0 || d->rh <= 0)
            return;
        fargb = shade_pixel(d->fill.argb, flash, mul);
        fa = fargb >> 24;
        if (fa == 0)
            return;
        ex0 = iv->a > 0 ? cx : cx - (double)d->rw * bw;
        ex1 = iv->a > 0 ? cx + (double)d->rw * bw : cx;
        ey0 = iv->d > 0 ? cy : cy - (double)d->rh * bh;
        ey1 = iv->d > 0 ? cy + (double)d->rh * bh : cy;
        if (isfinite(ex0) && isfinite(ex1) && isfinite(ey0) && isfinite(ey1)) {
            fx0 = clamp_i64(fast_floor(ex0) - 2.0, X0, X1);
            while (fx0 > X0 && rect_hit_x(p, d->rw, fx0 - 1))
                fx0--;
            while (fx0 <= X1 && !rect_hit_x(p, d->rw, fx0))
                fx0++;
            if (fx0 > X1)
                return;
            fx1 = clamp_i64(fast_floor(ex1) + 2.0, fx0, X1);
            while (fx1 < X1 && rect_hit_x(p, d->rw, fx1 + 1))
                fx1++;
            while (fx1 >= fx0 && !rect_hit_x(p, d->rw, fx1))
                fx1--;
            if (fx1 < fx0)
                return;

            fy0 = clamp_i64(fast_floor(ey0) - 2.0, Y0, Y1);
            while (fy0 > Y0 && rect_hit_y(p, d->rh, fy0 - 1))
                fy0--;
            while (fy0 <= Y1 && !rect_hit_y(p, d->rh, fy0))
                fy0++;
            if (fy0 > Y1)
                return;
            fy1 = clamp_i64(fast_floor(ey1) + 2.0, fy0, Y1);
            while (fy1 < Y1 && rect_hit_y(p, d->rh, fy1 + 1))
                fy1++;
            while (fy1 >= fy0 && !rect_hit_y(p, d->rh, fy1))
                fy1--;
            if (fy1 < fy0)
                return;

            rgb = fargb & 0xFFFFFFu;
            a = alpha * (double)fa / 255.0;
            opaque = alpha >= 1.0 && fa == 255;
            for (Y = fy0; Y <= fy1; Y++)
                fill_span(ROWP(surf, Y), fx0, fx1, rgb, a, opaque);
            return;
        }
    }

    /* Fast path 2: unit-scale (bw == 1, bh == 1) on normal RGB without gradients */
    if (normal_rgb && no_grad && bw == 1.0 && bh == 1.0 && fabs(cx) < 1e6 && fabs(cy) < 1e6 && fabs(iv->tx) < 1e6
        && fabs(iv->ty) < 1e6 && fabs(p->ox) < 1e6 && fabs(p->oy) < 1e6) {
        double fcx = cx - fast_floor(cx), fcy = cy - fast_floor(cy);
        if ((fcx == 0.0 || (fcx > 1e-9 && fcx < 1.0 - 1e-9)) && (fcy == 0.0 || (fcy > 1e-9 && fcy < 1.0 - 1e-9))) {
            int64_t cx_off = (int64_t)fast_floor(cx) + (fcx != 0.0 ? 1 : 0);
            int64_t cy_off = (int64_t)fast_floor(cy) + (fcy != 0.0 ? 1 : 0);

            /* 2a: upright unit-scale (unrotated, unflipped; includes ALL unit-scale non-gradient Circles!) */
            if (iv->b == 0 && iv->c == 0 && iv->a == 1.0 && iv->d == 1.0) {
                switch (d->kind) {
                case K_CIRCLE: {
                    int r = d->r, inner = r - d->lw;
                    uint32_t fargb = d->fill.set ? shade_pixel(d->fill.argb, flash, mul) : 0;
                    uint32_t largb = d->line.set ? shade_pixel(d->line.argb, flash, mul) : 0;
                    uint32_t fa_b = fargb >> 24, la_b = largb >> 24;
                    int has_line = la_b != 0, has_fill = fa_b != 0;
                    int line_geo = d->line.set && (d->line.argb >> 24) != 0;  /* (its ring, even tinted away) */
                    uint32_t fcol = fargb & 0xFFFFFFu, lcol = largb & 0xFFFFFFu;
                    double fa = alpha * (double)fa_b / 255.0, la = alpha * (double)la_b / 255.0;
                    int fopaque = alpha >= 1.0 && fa_b == 255, lopaque = alpha >= 1.0 && la_b == 255;
                    int64_t y0 = cy_off > Y0 ? cy_off : Y0;
                    int64_t y1 = cy_off + 2 * (int64_t)r < Y1 ? cy_off + 2 * (int64_t)r : Y1;
                    int64_t xmid = cx_off + r;
                    if (!has_line && !has_fill)
                        return;
                    for (Y = y0; Y <= y1; Y++) {
                        int j = (int)(Y - cy_off) - r, aj = j < 0 ? -j : j;
                        int64_t sp = circle_span(r, aj);
                        int64_t lx = xmid - sp, rx = xmid + sp;
                        uint32_t *row;
                        if (lx < X0)
                            lx = X0;
                        if (rx > X1)
                            rx = X1;
                        if (lx > rx)
                            continue;
                        row = ROWP(surf, Y);
                        if (!line_geo)
                            fill_span(row, lx, rx, fcol, fa, fopaque);
                        else if (inner < 0 || aj > inner) {
                            if (has_line)
                                fill_span(row, lx, rx, lcol, la, lopaque);
                        } else {
                            int64_t isp = circle_span(inner, aj);
                            int64_t ilx = xmid - isp, irx = xmid + isp;
                            if (has_line)
                                fill_span(row, lx, ilx - 1 < rx ? ilx - 1 : rx, lcol, la, lopaque);
                            if (has_fill)
                                fill_span(row, ilx > lx ? ilx : lx, irx < rx ? irx : rx, fcol, fa, fopaque);
                            if (has_line)
                                fill_span(row, irx + 1 > lx ? irx + 1 : lx, rx, lcol, la, lopaque);
                        }
                    }
                    return;
                }
                case K_RECT: {
                    /* (visible outline here; no visible outline handled by Fast path 1) */
                    int64_t y0 = cy_off > Y0 ? cy_off : Y0;
                    int64_t y1 = cy_off + d->rh - 1 < Y1 ? cy_off + d->rh - 1 : Y1;
                    int64_t x0 = cx_off > X0 ? cx_off : X0;
                    int64_t x1 = cx_off + d->rw - 1 < X1 ? cx_off + d->rw - 1 : X1;
                    uint32_t fargb = d->fill.set ? shade_pixel(d->fill.argb, flash, mul) : 0;
                    uint32_t largb = d->line.set ? shade_pixel(d->line.argb, flash, mul) : 0;
                    uint32_t fa_b = fargb >> 24, la_b = largb >> 24;
                    int has_fill = fa_b != 0, has_line = la_b != 0;
                    int line_geo = d->line.set && (d->line.argb >> 24) != 0;  /* (its frame, even tinted away) */
                    uint32_t fcol = fargb & 0xFFFFFFu, lcol = largb & 0xFFFFFFu;
                    double fa = alpha * (double)fa_b / 255.0, la = alpha * (double)la_b / 255.0;
                    int fopaque = alpha >= 1.0 && fa_b == 255, lopaque = alpha >= 1.0 && la_b == 255;
                    int64_t ix0 = cx_off + d->lw, ix1 = cx_off + d->rw - d->lw - 1;
                    if (x0 > x1 || y0 > y1 || (!has_line && !has_fill))
                        return;
                    for (Y = y0; Y <= y1; Y++) {
                        int64_t by = Y - cy_off;
                        uint32_t *row = ROWP(surf, Y);
                        if (!line_geo)
                            fill_span(row, x0, x1, fcol, fa, fopaque);
                        else if (by < d->lw || by >= d->rh - d->lw || ix0 > ix1) {
                            if (has_line)
                                fill_span(row, x0, x1, lcol, la, lopaque);
                        } else {
                            if (has_line)
                                fill_span(row, x0, ix0 - 1 < x1 ? ix0 - 1 : x1, lcol, la, lopaque);
                            if (has_fill)
                                fill_span(row, ix0 > x0 ? ix0 : x0, ix1 < x1 ? ix1 : x1, fcol, fa, fopaque);
                            if (has_line)
                                fill_span(row, ix1 + 1 > x0 ? ix1 + 1 : x0, x1, lcol, la, lopaque);
                        }
                    }
                    return;
                }
                case K_SHAPE: {
                    int64_t y0 = cy_off > Y0 ? cy_off : Y0;
                    int64_t y1 = cy_off + d->gh - 1 < Y1 ? cy_off + d->gh - 1 : Y1;
                    int64_t x0 = cx_off > X0 ? cx_off : X0;
                    int64_t x1 = cx_off + d->gw - 1 < X1 ? cx_off + d->gw - 1 : X1;
                    uint32_t fargb = d->fill.set ? shade_pixel(d->fill.argb, flash, mul) : 0;
                    uint32_t largb = d->line.set ? shade_pixel(d->line.argb, flash, mul) : 0;
                    uint32_t fa_b = fargb >> 24, la_b = largb >> 24;
                    int has_line = la_b != 0, has_fill = fa_b != 0;
                    int line_geo = d->line.set && (d->line.argb >> 24) != 0;  /* (its outline, even tinted away) */
                    uint32_t fcol = fargb & 0xFFFFFFu, lcol = largb & 0xFFFFFFu;
                    double fa = alpha * (double)fa_b / 255.0, la = alpha * (double)la_b / 255.0;
                    int fopaque = alpha >= 1.0 && fa_b == 255, lopaque = alpha >= 1.0 && la_b == 255;
                    if (d->cells == NULL || (!has_line && !has_fill) || x0 > x1 || y0 > y1)
                        return;
                    for (Y = y0; Y <= y1; Y++) {
                        const unsigned char *crow = d->cells + (size_t)(Y - cy_off) * (size_t)d->gw + (size_t)(x0 - cx_off);
                        uint32_t *row = ROWP(surf, Y) + (size_t)x0;
                        size_t cnt = (size_t)(x1 - x0 + 1);
                        for (i = 0; i < cnt; i++) {
                            unsigned char cell = crow[i];
                            if (cell == 0)
                                continue;
                            if (cell == 2 && line_geo) {
                                if (has_line && lopaque)
                                    row[i] = lcol;
                                else if (has_line)
                                    blend(&row[i], 0xFF000000u | lcol, la);
                            } else if (has_fill) {
                                if (fopaque)
                                    row[i] = fcol;
                                else
                                    blend(&row[i], 0xFF000000u | fcol, fa);
                            }
                        }
                    }
                    return;
                }
                case K_IMAGE:
                case K_SPRITE: {
                    int64_t y0 = cy_off > Y0 ? cy_off : Y0;
                    int64_t y1 = cy_off + d->h - 1 < Y1 ? cy_off + d->h - 1 : Y1;
                    int64_t x0 = cx_off > X0 ? cx_off : X0;
                    int64_t x1 = cx_off + d->w - 1 < X1 ? cx_off + d->w - 1 : X1;
                    if (d->pic == NULL || x0 > x1 || y0 > y1)
                        return;
                    for (Y = y0; Y <= y1; Y++) {
                        const uint32_t *srow = d->pic->pix
                            + ((size_t)d->ry + (size_t)(Y - cy_off)) * (size_t)d->pic->w
                            + (size_t)d->rx + (size_t)(x0 - cx_off);
                        uint32_t *row = ROWP(surf, Y) + (size_t)x0;
                        size_t cnt = (size_t)(x1 - x0 + 1);
                        for (i = 0; i < cnt; i++) {
                            uint32_t q = shade_pixel(srow[i], flash, mul);
                            uint32_t qa = q >> 24;
                            if (qa == 0)
                                continue;
                            if (alpha >= 1 && qa == 255)
                                row[i] = q & 0xFFFFFFu;
                            else
                                blend(&row[i], q, alpha * (double)qa / 255.0);
                        }
                    }
                    return;
                }
                case K_DOTMAP:
                case K_TEXT: {
                    int64_t y0 = cy_off > Y0 ? cy_off : Y0;
                    int64_t y1 = cy_off + d->h - 1 < Y1 ? cy_off + d->h - 1 : Y1;
                    int64_t x0 = cx_off > X0 ? cx_off : X0;
                    int64_t x1 = cx_off + d->w - 1 < X1 ? cx_off + d->w - 1 : X1;
                    int is_text = d->kind == K_TEXT;
                    uint32_t targb = shade_pixel(d->color, flash, mul);
                    uint32_t ta_b = targb >> 24;
                    uint32_t tcol = targb & 0xFFFFFFu;
                    double ta = alpha * (double)ta_b / 255.0;
                    int topaque = alpha >= 1.0 && ta_b == 255;
                    if (d->pix == NULL || x0 > x1 || y0 > y1 || (is_text && ta_b == 0))
                        return;
                    for (Y = y0; Y <= y1; Y++) {
                        const uint32_t *srow = d->pix + (size_t)(Y - cy_off) * (size_t)d->w + (size_t)(x0 - cx_off);
                        uint32_t *row = ROWP(surf, Y) + (size_t)x0;
                        size_t cnt = (size_t)(x1 - x0 + 1);
                        if (is_text) {
                            for (i = 0; i < cnt; i++) {
                                if (srow[i]) {
                                    if (topaque)
                                        row[i] = tcol;
                                    else
                                        blend(&row[i], 0xFF000000u | tcol, ta);
                                }
                            }
                        } else {
                            for (i = 0; i < cnt; i++) {
                                uint32_t q = shade_pixel(srow[i], flash, mul);
                                uint32_t qa = q >> 24;
                                if (qa == 0)
                                    continue;
                                if (alpha >= 1 && qa == 255)
                                    row[i] = q & 0xFFFFFFu;
                                else
                                    blend(&row[i], q, alpha * (double)qa / 255.0);
                            }
                        }
                    }
                    return;
                }
                default:
                    break;
                }
            } else if (d->kind == K_SHAPE) {
                /* 2b: rotated/flipped unit-scale Shape: direct pixel walk, no colblock/rowcolor scratch */
                int gw = d->gw, gh = d->gh;
                const unsigned char *cells = d->cells;
                uint32_t fargb = d->fill.set ? shade_pixel(d->fill.argb, flash, mul) : 0;
                uint32_t largb = d->line.set ? shade_pixel(d->line.argb, flash, mul) : 0;
                uint32_t fa_b = fargb >> 24, la_b = largb >> 24;
                int has_line = la_b != 0, has_fill = fa_b != 0;
                int line_geo = d->line.set && (d->line.argb >> 24) != 0;
                uint32_t fcol = fargb & 0xFFFFFFu, lcol = largb & 0xFFFFFFu;
                double fa = alpha * (double)fa_b / 255.0, la = alpha * (double)la_b / 255.0;
                int fopaque = alpha >= 1.0 && fa_b == 255, lopaque = alpha >= 1.0 && la_b == 255;
                double ia = iv->a, ib = iv->b, ic = iv->c, id = iv->d, itx = iv->tx, ity = iv->ty;
                double pox = p->ox, poy = p->oy, dou = d->ou, dov = d->ov;
                if (cells == NULL || (!has_line && !has_fill))
                    return;
                for (Y = Y0; Y <= Y1; Y++) {
                    double dy = (cy + ((double)(Y - cy_off) + 0.5)) - ity;
                    double bu = ib * dy, bv = id * dy;
                    uint32_t *row = ROWP(surf, Y);
                    for (X = X0; X <= X1; X++) {
                        double dx = (cx + ((double)(X - cx_off) + 0.5)) - itx;
                        double u = ia * dx + bu, v = ic * dx + bv;
                        double gi = fast_floor((u + pox) - dou), gj = fast_floor((v + poy) - dov);
                        if (gi >= 0 && gj >= 0 && gi < gw && gj < gh) {
                            unsigned char cell = cells[(size_t)gj * (size_t)gw + (size_t)gi];
                            if (cell == 0)
                                continue;
                            if (cell == 2 && line_geo) {
                                if (has_line && lopaque)
                                    row[X] = lcol;
                                else if (has_line)
                                    blend(&row[X], 0xFF000000u | lcol, la);
                            } else if (has_fill) {
                                if (fopaque)
                                    row[X] = fcol;
                                else
                                    blend(&row[X], 0xFF000000u | fcol, fa);
                            }
                        }
                    }
                }
                return;
            }
        }
    }

    nx = (size_t)(X1 - X0 + 1);
    if (!room_cols(s, nx)) {                    /* (no memory for the two rows: block by block, slower) */
        int want_norm = surf->lit_active && p->lit_norm_mode != PXL_NORM_NONE;
        for (Y = Y0; Y <= Y1; Y++) {
            double yc = cy + (fast_floor(((double)Y - cy) / bh) + 0.5) * bh;
            double dy = yc - iv->ty, bu = iv->b * dy, bv = iv->d * dy;
            uint32_t *row = ROWP(surf, Y);
            /* in a lit group the normals too, as the rows below write them */
            uint32_t *nrow = surf->lit_active ? surf->litbuf->normal + (size_t)(Y - surf->y0) * (size_t)px.w : NULL;
            uint32_t *erow = nrow != NULL && surf->lit_lg->has_emissive_blend
                                 ? surf->litbuf->emissive + (size_t)(Y - surf->y0) * (size_t)px.w
                                 : NULL;
            for (X = X0; X <= X1; X++) {
                double bx = fast_floor(((double)X - cx) / bw);
                double dx = (cx + (bx + 0.5) * bw) - iv->tx;
                double uu = iv->a * dx + bu + p->ox, vv = iv->c * dx + bv + p->oy;
                uint32_t q = sample_shaded(p, uu, vv);
                if (q >> 24) {
                    double ea = alpha * (double)(q >> 24) / 255.0;
                    put_px(surf, &row[X], q, ea, p->blend);
                    if (nrow != NULL && ea >= (128.0 / 255.0)) {
                        nrow[X] = want_norm ? sample_normal(p, uu, vv) : PXL_PACK_NORM(0, 0, 127, p->mat_id);
                        if (erow != NULL)
                            erow[X] = 0;
                    }
                }
            }
        }
        return;
    }
    /* each column's block and inverse-x terms once for the rows, each block row's colors once for all its
       screen rows: the same expressions as block by block, so the same picture */
    {
        double ia = iv->a, ic = iv->c, itx = iv->tx;
        for (i = 0; i < nx; i++) {
            double bx = fast_floor(((double)(X0 + (int64_t)i) - cx) / bw);
            double dx = (cx + (bx + 0.5) * bw) - itx;
            s->colblock[i] = bx;
            s->colu[i] = ia * dx;
            s->colv[i] = ic * dx;
        }
    }
    lastby = nan("");
    if (normal_rgb && no_grad && d->kind == K_SHAPE) {
        int gw = d->gw, gh = d->gh;
        const unsigned char *cells = d->cells;
        uint32_t fargb = d->fill.set ? shade_pixel(d->fill.argb, flash, mul) : 0;
        uint32_t largb = d->line.set ? shade_pixel(d->line.argb, flash, mul) : 0;
        uint32_t fa_b = fargb >> 24, la_b = largb >> 24;
        int has_line = la_b != 0, has_fill = fa_b != 0;
        int line_geo = d->line.set && (d->line.argb >> 24) != 0;
        double pox = p->ox, poy = p->oy, dou = d->ou, dov = d->ov;
        int all_opaque = alpha >= 1.0 && (!has_fill || fa_b == 255) && (!has_line || la_b == 255);
        if (cells == NULL || (!has_line && !has_fill))
            return;
        for (Y = Y0; Y <= Y1; Y++) {
            double by = fast_floor(((double)Y - cy) / bh);
            uint32_t *row = ROWP(surf, Y) + (size_t)X0;
            if (by != lastby) {
                double yc = cy + (by + 0.5) * bh, dy = yc - iv->ty, bu = iv->b * dy, bv = iv->d * dy, last = nan("");
                uint32_t q = 0;
                for (i = 0; i < nx; i++) {
                    if (s->colblock[i] != last) {
                        double gi = fast_floor(((s->colu[i] + bu) + pox) - dou);
                        double gj = fast_floor(((s->colv[i] + bv) + poy) - dov);
                        q = 0;
                        if (gi >= 0 && gj >= 0 && gi < gw && gj < gh) {
                            unsigned char cell = cells[(size_t)gj * (size_t)gw + (size_t)gi];
                            if (cell == 2 && line_geo)
                                q = has_line ? largb : 0;
                            else if (cell != 0 && has_fill)
                                q = fargb;
                        }
                        last = s->colblock[i];
                    }
                    s->rowcolor[i] = q;
                }
                lastby = by;
            }
            if (all_opaque) {
                for (i = 0; i < nx; i++) {
                    uint32_t q = s->rowcolor[i];
                    if (q)
                        row[i] = q & 0xFFFFFFu;
                }
            } else {
                for (i = 0; i < nx; i++) {
                    uint32_t q = s->rowcolor[i];
                    uint32_t qa = q >> 24;
                    if (qa == 0)
                        continue;
                    if (alpha >= 1.0 && qa == 255)
                        row[i] = q & 0xFFFFFFu;
                    else
                        blend(&row[i], q, alpha * (double)qa / 255.0);
                }
            }
        }
        return;
    }
    for (Y = Y0; Y <= Y1; Y++) {
        double by = fast_floor(((double)Y - cy) / bh);
        uint32_t *row = ROWP(surf, Y) + (size_t)X0;
        int want_norm = surf->lit_active && p->lit_norm_mode != PXL_NORM_NONE;
        if (by != lastby) {                     /* a new block row: its colors (and world normals if lit) */
            double yc = cy + (by + 0.5) * bh, dy = yc - iv->ty, bu = iv->b * dy, bv = iv->d * dy, last = nan("");
            uint32_t q = 0, qn = PXL_PACK_NORM(0, 0, 127, p->mat_id);
            for (i = 0; i < nx; i++) {
                if (s->colblock[i] != last) {
                    double uu = (s->colu[i] + bu) + p->ox, vv = (s->colv[i] + bv) + p->oy;
                    q = sample_shaded(p, uu, vv);
                    if (want_norm && (q >> 24) != 0)
                        qn = sample_normal(p, uu, vv);
                    last = s->colblock[i];
                }
                s->rowcolor[i] = q;
                if (want_norm)
                    s->rownorm[i] = qn;
            }
            lastby = by;
        }
        if (normal_rgb) {
            if (alpha >= 1) {                   /* (opaque points on normal RGB: blend would only store them) */
                for (i = 0; i < nx; i++) {
                    uint32_t q = s->rowcolor[i];
                    if ((q >> 24) == 255)
                        row[i] = q & 0xFFFFFF;
                    else if (q >> 24)
                        blend(&row[i], q, alpha * (double)(q >> 24) / 255.0);
                }
            } else {
                for (i = 0; i < nx; i++) {
                    uint32_t q = s->rowcolor[i];
                    if (q >> 24)
                        blend(&row[i], q, alpha * (double)(q >> 24) / 255.0);
                }
            }
        } else if (surf->lit_active) {
            uint32_t *nrow = surf->litbuf->normal + (size_t)(Y - surf->y0) * (size_t)px.w + (size_t)X0;
            uint32_t *erow = surf->lit_lg->has_emissive_blend
                                 ? surf->litbuf->emissive + (size_t)(Y - surf->y0) * (size_t)px.w + (size_t)X0
                                 : NULL;
            uint32_t flat_nw = PXL_PACK_NORM(0, 0, 127, p->mat_id);
            for (i = 0; i < nx; i++) {
                uint32_t q = s->rowcolor[i];
                if (q >> 24) {
                    double ea = alpha * (double)(q >> 24) / 255.0;
                    put_px(surf, &row[i], q, ea, p->blend);
                    if (ea >= (128.0 / 255.0)) {
                        nrow[i] = want_norm ? s->rownorm[i] : flat_nw;
                        if (erow != NULL)
                            erow[i] = 0;
                    }
                }
            }
        } else {
            for (i = 0; i < nx; i++) {
                uint32_t q = s->rowcolor[i];
                if (q >> 24)
                    put_px(surf, &row[i], q, alpha * (double)(q >> 24) / 255.0, p->blend);
            }
        }
    }
}

static int push_mat(const Mat *m) {
    if (ncollect_mats == capcollect_mats) {
        int cap = capcollect_mats < 32 ? 32 : capcollect_mats * 2;
        Mat *nm = (Mat *)realloc(collect_mats, (size_t)cap * sizeof(Mat));
        uint8_t *nt;
        int *ci;
        if (nm == NULL) {
            parts_short = 1;
            return -1;
        }
        collect_mats = nm;
        nt = (uint8_t *)realloc(collect_trans, (size_t)cap * sizeof(uint8_t));
        if (nt == NULL) {
            parts_short = 1;
            return -1;
        }
        collect_trans = nt;
        ci = (int *)realloc(collect_clip, (size_t)cap * sizeof(int));
        if (ci == NULL) {
            parts_short = 1;
            return -1;
        }
        collect_clip = ci;
        capcollect_mats = cap;
    }
    collect_mats[ncollect_mats] = *m;
    collect_trans[ncollect_mats] = (uint8_t)(m->a == 1.0 && m->b == 0.0 && m->c == 0.0 && m->d == 1.0);
    collect_clip[ncollect_mats] = -1;
    return ncollect_mats++;
}

static int push_item(const Dobj *d, uint8_t op, uint8_t blend, double alpha, uint32_t flash, uint32_t mul,
                     int parent, int lit_id, uint8_t mat_id) {
    if (ndraw_items == capdraw_items) {
        size_t cap = capdraw_items < 256 ? 256 : capdraw_items * 2;
        DrawItem *ni = (DrawItem *)realloc(draw_items, cap * sizeof(DrawItem));
        if (ni == NULL) {
            parts_short = 1;
            return 0;
        }
        draw_items = ni;
        capdraw_items = cap;
    }
    draw_items[ndraw_items].d = d;
    draw_items[ndraw_items].op = op;
    draw_items[ndraw_items].blend = blend;
    draw_items[ndraw_items].alpha = alpha;
    draw_items[ndraw_items].flash = flash;
    draw_items[ndraw_items].mul = mul;
    draw_items[ndraw_items].parent = parent;
    draw_items[ndraw_items].lit_id = lit_id;
    draw_items[ndraw_items].mat_id = mat_id;
    ndraw_items++;
    return 1;
}

static void collect_lit_scan(const List *l, const Mat *parent, double alpha, uint32_t mul, const Clip *clip,
                             int draws, PxlLitGroup *lg);

static void flatten(const List *l, int parent_idx, double alpha, double lalpha, uint32_t flash, uint32_t mul,
                    int clip, int iso_depth, int cur_lit) {
    /* flatten visible non-group objects in drawing order (groups resolved serially, place() done later);
       isolated blend groups emit OP_LAYER_BEGIN/END; lit groups emit OP_LIT_BEGIN/END (no nested lit groups).
       Inside a lit group it gathers lights, occluders and materials by the rules of collect_lit_scan (the OOM
       fallback's), so both paths light alike: lalpha is the alpha from the lit group down that isolated blend
       groups do not reset (a light's intensity), and a group clipped to nothing still gives its lights and
       occluders (a clip cuts drawing and touch only). */
    int k;
    for (k = 0; k < l->n && !parts_short; k++) {
        const Dobj *d = l->items[k];
        uint32_t f = flash != NOTINT ? flash : d->flash != NULL && d->flash->on ? d->flash->color : NOTINT;
        uint32_t m_mul = d->mul_tint.set ? px_mul_argb(mul, d->mul_tint.argb) : mul;
        double a = drawn_alpha(d, alpha), la = drawn_alpha(d, lalpha);
        if (a <= 0)
            continue;
        if (d->kind == K_LIGHT) {
            if (cur_lit >= 0) {
                Mat lm = local(d), m = parent_idx >= 0 ? times(&collect_mats[parent_idx], &lm) : lm;
                collect_light(d, &m, la, &lit_groups[cur_lit]);
            }
            continue;
        }
        if (d->kind == K_OCCLUDER) {
            if (cur_lit >= 0) {
                Mat lm = local(d), m = parent_idx >= 0 ? times(&collect_mats[parent_idx], &lm) : lm;
                collect_occluder(d, &m, &lit_groups[cur_lit]);
            }
            continue;
        }
        if (d->kind == K_GROUP) {
            Mat lm = local(d), m = parent_idx >= 0 ? times(&collect_mats[parent_idx], &lm) : lm;
            int idx = push_mat(&m), ci = clip;
            int is_lit = d->lit != NULL && d->lit->lit_enabled && cur_lit < 0 && iso_depth < PX_ISO_MAX;
            if (idx < 0)
                continue;
            if (d->has_clip) {
                ci = push_clip(d, &m, clip);
                if (ci < 0)
                    continue;                   /* (no memory: parts_short, the fallback draws it) */
                if (clip_empty(&clips[ci])) {
                    /* nothing of it shows; inside a lit group its lights and occluders still count */
                    if (cur_lit >= 0)
                        collect_lit_scan(&d->kids, &m, la, m_mul, NULL, 0, &lit_groups[cur_lit]);
                    continue;
                }
            }
            collect_clip[idx] = ci;
            if (is_lit) {
                int lid = litgroup_alloc(d->lit->ambient, d->lit->quantize, d->lit->debug_mode);
                size_t bidx = ndraw_items;
                if (lid < 0)
                    return;
                if (!push_item(d, OP_LIT_BEGIN, d->blend, a, NOTINT, 0xFFFFFFFFu, -1, lid, 0))
                    return;
                if (iso_depth + 1 > max_iso_depth)
                    max_iso_depth = iso_depth + 1;
                flatten(&d->kids, idx, 1.0, 1.0, f, m_mul, ci, iso_depth + 1, lid);
                if (parts_short)
                    return;
                if (ndraw_items == bidx + 1)
                    ndraw_items = bidx;         /* empty lit group: drop BEGIN */
                else if (!push_item(d, OP_LIT_END, d->blend, a, NOTINT, 0xFFFFFFFFu, -1, lid, 0))
                    return;
            } else if (d->blend != BLEND_NORMAL && iso_depth < PX_ISO_MAX) {
                size_t bidx = ndraw_items;
                if (!push_item(d, OP_LAYER_BEGIN, d->blend, a, NOTINT, 0xFFFFFFFFu, -1, -1, 0))
                    return;
                if (iso_depth + 1 > max_iso_depth)
                    max_iso_depth = iso_depth + 1;
                flatten(&d->kids, idx, 1.0, la, f, m_mul, ci, iso_depth + 1, cur_lit);
                if (parts_short)
                    return;
                if (ndraw_items == bidx + 1)
                    ndraw_items = bidx;         /* empty isolated group: drop BEGIN */
                else if (!push_item(d, OP_LAYER_END, d->blend, a, NOTINT, 0xFFFFFFFFu, -1, -1, 0))
                    return;
            } else {
                flatten(&d->kids, idx, a, la, f, m_mul, ci, iso_depth, cur_lit);
            }
        } else {
            uint8_t mid = 0;
            if ((m_mul >> 24) == 0)
                continue;                       /* tinted away (a flash keeps the tint's alpha): nor its shadow */
            if (cur_lit >= 0) {
                PxlLitGroup *lg = &lit_groups[cur_lit];
                if (d->blend == BLEND_ADD || d->blend == BLEND_SCREEN)
                    lg->has_emissive_blend = 1;
                if (d->lit != NULL) {
                    if (d->lit->occ_enabled) {
                        Mat lm = local(d), m = parent_idx >= 0 ? times(&collect_mats[parent_idx], &lm) : lm;
                        collect_occluder(d, &m, lg);
                    }
                    if (d->lit->norm_mode == PXL_NORM_BEVEL)
                        ensure_bevel_cache(l->items[k]);
                    if (d->lit->norm_mode != PXL_NORM_NONE)
                        lg->has_normal_tex = 1;
                    mid = pxl_litgroup_add_mat(lg, d->lit->spec_str, d->lit->spec_tier, d->lit->emissive);
                }
            }
            if (!push_item(d, OP_DRAW, d->blend, a, f, m_mul, parent_idx, cur_lit, mid))
                return;
        }
    }
}

static void flatten_all(void) {
    int k;
    for (k = 0; k < nroots() && !parts_short; k++) {
        const Stage *s = root_at(k);
        if (!s->shown || s->alpha <= 0)
            continue;
        if (stage_moved(s)) {
            Mat m = stage_mat(s);
            int idx = push_mat(&m);
            if (idx >= 0)
                flatten(&s->kids, idx, s->alpha, s->alpha, NOTINT, 0xFFFFFFFFu, -1, 0, -1);
        } else
            flatten(&s->kids, -1, s->alpha, s->alpha, NOTINT, 0xFFFFFFFFu, -1, 0, -1);
    }
}

static int place_clipped(const DrawItem *it, Part *p) {
    /* place_item, cut to its clip: p->clip the clip still to cut each row by */
    int ci;
    if (it->op != OP_DRAW) {
        p->d = it->d;
        p->op = it->op;
        p->blend = it->blend;
        p->alpha = it->alpha;
        p->lit_id = it->lit_id;
        p->mat_id = 0;
        p->lit_norm_mode = PXL_NORM_NONE;
        p->lit_nmap = NULL;
        p->X0 = p->X1 = p->Y0 = p->Y1 = 0;
        p->clip = -1;
        return 1;
    }
    ci = it->parent >= 0 ? collect_clip[it->parent] : -1;
    if (!place_item(it, p))
        return 0;
    p->lit_id = it->lit_id;
    p->mat_id = it->mat_id;
    p->clip = -1;
    if (ci < 0)
        return 1;
    if (!clip_part(p, &clips[ci]))
        return 0;
    if (!clips[ci].rect)
        p->clip = ci;
    return 1;
}

static void draw_clip(const Surf *surf, const Part *p, const Clip *c, int64_t ylo, int64_t yhi, Scratch *s) {
    /* draw_rows of a part whose box is cut to its clip c's (NULL none): a clip not upright, each row cut to the
       run of every clip around it. A row of the part drawn alone is drawn as in all its rows (each point from
       its own block), so the points left are the same as without the clip */
    int64_t Y, Y0 = p->Y0 > ylo ? p->Y0 : ylo, Y1 = p->Y1 < yhi ? p->Y1 : yhi;
    if (c == NULL || c->rect) {
        draw_rows(surf, p, ylo, yhi, s);
        return;
    }
    for (Y = Y0; Y <= Y1; Y++) {
        int64_t lo = p->X0, hi = p->X1;
        if (c->runs >= 0) {
            const int *r = clip_runs + c->runs + 2 * (Y - c->Y0);
            lo = lo > r[0] ? lo : r[0];
            hi = hi < r[1] ? hi : r[1];
        } else {
            const Clip *k;
            for (k = c; k != NULL && !k->rect; k = k->up)  /* (an upright one's box is in p's already) */
                if (!clip_run(k, 1, (double)Y, 0, 3, &lo, &hi))
                    break;
            if (k != NULL && !k->rect)
                continue;
        }
        if (lo <= hi) {
            Part q = *p;
            q.X0 = (int16_t)lo;
            q.X1 = (int16_t)hi;
            draw_rows(surf, &q, Y, Y, s);
        }
    }
}

static void place_chunk(void *ctx, int t, int w) {
    size_t a = (size_t)t * 128, b = a + 128, i;
    (void)ctx;
    (void)w;
    if (b > ndraw_items)
        b = ndraw_items;
    for (i = a; i < b; i++)
        if (!place_clipped(&draw_items[i], &parts[i])) {
            parts[i].op = OP_DRAW;
            parts[i].Y1 = -1;
        }
}

static int resolve_layer_boxes(void) {
    /* serial pass over parts[]: compute union screen box of every isolated blend group and set it on BOTH
       its BEGIN and END markers (or Y1 = -1 on both if no visible children landed on screen). Returns the
       actual max active nesting depth needed for per-band layer buffers. */
    struct {
        size_t begin;
        int has;
        int16_t x0, x1, y0, y1;
    } st[PX_ISO_MAX];
    int sp = 0, active_depth = 0;
    size_t k;
    for (k = 0; k < nparts; k++) {
        Part *p = &parts[k];
        if (p->op == OP_LAYER_BEGIN || p->op == OP_LIT_BEGIN) {
            if (sp >= PX_ISO_MAX)
                return -1;
            st[sp].begin = k;
            st[sp].has = 0;
            st[sp].x0 = (int16_t)px.w;
            st[sp].x1 = -1;
            st[sp].y0 = (int16_t)px.h;
            st[sp].y1 = -1;
            sp++;
        } else if (p->op == OP_LAYER_END || p->op == OP_LIT_END) {
            size_t bidx;
            int has;
            int16_t x0, x1, y0, y1;
            if (sp <= 0)
                return -1;
            sp--;
            bidx = st[sp].begin;
            has = st[sp].has;
            x0 = st[sp].x0;
            x1 = st[sp].x1;
            y0 = st[sp].y0;
            y1 = st[sp].y1;
            if (!has) {
                parts[bidx].Y1 = -1;
                p->Y1 = -1;
            } else {
                if (sp + 1 > active_depth)
                    active_depth = sp + 1;
                parts[bidx].X0 = p->X0 = x0;
                parts[bidx].X1 = p->X1 = x1;
                parts[bidx].Y0 = p->Y0 = y0;
                parts[bidx].Y1 = p->Y1 = y1;
                if (p->op == OP_LIT_END && p->lit_id >= 0 && p->lit_id < nlit_groups) {
                    lit_groups[p->lit_id].gx0 = x0;
                    lit_groups[p->lit_id].gx1 = x1;
                    lit_groups[p->lit_id].gy0 = y0;
                    lit_groups[p->lit_id].gy1 = y1;
                }
                if (sp > 0) {
                    if (!st[sp - 1].has || x0 < st[sp - 1].x0) st[sp - 1].x0 = x0;
                    if (!st[sp - 1].has || x1 > st[sp - 1].x1) st[sp - 1].x1 = x1;
                    if (!st[sp - 1].has || y0 < st[sp - 1].y0) st[sp - 1].y0 = y0;
                    if (!st[sp - 1].has || y1 > st[sp - 1].y1) st[sp - 1].y1 = y1;
                    st[sp - 1].has = 1;
                }
            }
        } else if (sp > 0 && p->Y1 >= 0) {
            if (!st[sp - 1].has || p->X0 < st[sp - 1].x0) st[sp - 1].x0 = p->X0;
            if (!st[sp - 1].has || p->X1 > st[sp - 1].x1) st[sp - 1].x1 = p->X1;
            if (!st[sp - 1].has || p->Y0 < st[sp - 1].y0) st[sp - 1].y0 = p->Y0;
            if (!st[sp - 1].has || p->Y1 > st[sp - 1].y1) st[sp - 1].y1 = p->Y1;
            st[sp - 1].has = 1;
        }
    }
    return sp == 0 ? active_depth : -1;
}

static int ensure_layer_bufs(int nworkers, int depth) {
    size_t need = (size_t)BAND * (size_t)px.w;
    int w, l;
    for (w = 0; w < nworkers; w++) {
        for (l = 0; l < depth; l++) {
            if (scratch[w].layer_cap[l] < need) {
                uint32_t *nb = (uint32_t *)realloc(scratch[w].layers[l], need * sizeof(uint32_t));
                if (nb == NULL)
                    return 0;
                scratch[w].layers[l] = nb;
                scratch[w].layer_cap[l] = need;
            }
        }
    }
    return 1;
}

static void collect_lit_scan(const List *l, const Mat *parent, double alpha, uint32_t mul, const Clip *clip,
                             int draws, PxlLitGroup *lg) {
    /* a lit group's lights, occluders and materials, in drawing order, by the rules flatten() keeps for the bands:
       alpha from the lit group down (isolated blend groups do not reset it), a drawable tinted to alpha 0 gives
       nothing (as it is not drawn), a group clipped to nothing (draws 0 under it) gives its lights and occluders
       but no materials. clip: the clip around l (NULL none) */
    int k;
    for (k = 0; k < l->n; k++) {
        Dobj *d = l->items[k];
        Mat lm = local(d), m = parent != NULL ? times(parent, &lm) : lm;
        uint32_t m_mul = d->mul_tint.set ? px_mul_argb(mul, d->mul_tint.argb) : mul;
        double a = drawn_alpha(d, alpha);
        if (a <= 0)
            continue;
        if (d->kind == K_GROUP) {
            Clip c;
            const Clip *next_clip = clip;
            int next_draws = draws;
            if (draws && d->has_clip) {
                clip_make(&c, d, &m, clip);
                if (clip_empty(&c))
                    next_draws = 0;
                else
                    next_clip = &c;
            }
            collect_lit_scan(&d->kids, &m, a, m_mul, next_clip, next_draws, lg);
        } else if (d->kind == K_LIGHT) {
            collect_light(d, &m, a, lg);
        } else if (d->kind == K_OCCLUDER) {
            collect_occluder(d, &m, lg);
        } else {
            if ((m_mul >> 24) == 0)
                continue;
            if (d->lit != NULL && d->lit->occ_enabled)
                collect_occluder(d, &m, lg);
            if (!draws)
                continue;
            if (d->blend == BLEND_ADD || d->blend == BLEND_SCREEN)
                lg->has_emissive_blend = 1;
            if (d->lit != NULL) {
                if (d->lit->norm_mode == PXL_NORM_BEVEL)
                    ensure_bevel_cache(d);
                if (d->lit->norm_mode != PXL_NORM_NONE)
                    lg->has_normal_tex = 1;
                pxl_litgroup_add_mat(lg, d->lit->spec_str, d->lit->spec_tier, d->lit->emissive);
            }
        }
    }
}

static void collect(const List *l, const Mat *parent, double alpha, uint32_t flash, uint32_t mul, const Surf *surf,
                    const Clip *clip, int iso_depth, PxlLitGroup *cur_lg) {
    /* OOM fallback (and SOFIA_PIXEL_FORCE_FALLBACK parity check): each object drawn directly onto surf;
       isolated blend & lit groups use full-screen buffers with identical pxl_shade_band() math. */
    int k;
    for (k = 0; k < l->n; k++) {
        const Dobj *d = l->items[k];
        Mat lm = local(d), m = parent != NULL ? times(parent, &lm) : lm;
        uint32_t f = flash != NOTINT ? flash : d->flash != NULL && d->flash->on ? d->flash->color : NOTINT;
        uint32_t m_mul = d->mul_tint.set ? px_mul_argb(mul, d->mul_tint.argb) : mul;
        double a = drawn_alpha(d, alpha);
        if (a <= 0 || d->kind == K_LIGHT || d->kind == K_OCCLUDER)
            continue;
        if (d->kind == K_GROUP) {
            Clip c;
            const Clip *next_clip = clip;
            if (d->has_clip) {
                clip_make(&c, d, &m, clip);
                if (clip_empty(&c))
                    continue;
                next_clip = &c;
            }
            if (d->lit != NULL && d->lit->lit_enabled && cur_lg == NULL && iso_depth < PX_ISO_MAX) {
                PxlLitGroup lg;
                PxlBandBuf fbuf;
                memset(&lg, 0, sizeof lg);
                memset(&fbuf, 0, sizeof fbuf);
                pxl_litgroup_reset(&lg, d->lit->ambient, d->lit->quantize, d->lit->debug_mode);
                collect_lit_scan(&d->kids, &m, 1.0, m_mul, next_clip, 1, &lg);
                pxl_prepare_group(&lg, px.w, px.h);
                stat_lights += lg.nlights;
                stat_occs += lg.noccs;
                stat_quads += lg.nquads;
                stat_lit_groups++;
                if (pxl_band_ensure(&fbuf, px.w, px.h, lg.has_spec, lg.has_emissive_blend)) {
                    Surf lsurf;
                    int64_t Y;
                    pxl_band_begin(&fbuf, 0, 0, px.h - 1, 0, px.w - 1, lg.has_emissive_blend);
                    memset(&lsurf, 0, sizeof lsurf);
                    lsurf.base = fbuf.albedo;
                    lsurf.y0 = 0;
                    lsurf.layer = 1;
                    lsurf.litbuf = &fbuf;
                    lsurf.lit_lg = &lg;
                    lsurf.lit_active = 1;
                    collect(&d->kids, &m, 1.0, f, m_mul, &lsurf, next_clip, iso_depth + 1, &lg);
                    pxl_shade_band(&lg, &fbuf, 0, 0, px.h - 1, 0, px.w - 1);
                    for (Y = 0; Y < px.h; Y++) {
                        const uint32_t *srow = fbuf.albedo + (size_t)Y * (size_t)px.w;
                        uint32_t *drow = ROWP(surf, Y);
                        composite_lit_row(surf, drow, srow, 0, px.w - 1, a, d->blend);
                    }
                    if (px.profile || diag_check)
                        prof_take(&fbuf);       /* (before pxl_band_free clears it) */
                    pxl_band_free(&fbuf);
                    pxl_litgroup_free(&lg);
                    continue;
                }
                pxl_band_free(&fbuf);
                pxl_litgroup_free(&lg);
            }
            if (d->blend != BLEND_NORMAL && iso_depth < PX_ISO_MAX) {
                size_t npix = (size_t)px.w * (size_t)px.h;
                uint32_t *buf = (uint32_t *)calloc(npix, sizeof(uint32_t));
                if (buf != NULL) {
                    Surf lsurf;
                    int64_t Y, X;
                    memset(&lsurf, 0, sizeof lsurf);
                    lsurf.base = buf;
                    lsurf.y0 = 0;
                    lsurf.layer = 1;
                    collect(&d->kids, &m, 1.0, f, m_mul, &lsurf, next_clip, iso_depth + 1, cur_lg);
                    for (Y = 0; Y < px.h; Y++) {
                        const uint32_t *srow = buf + (size_t)Y * (size_t)px.w;
                        uint32_t *drow = ROWP(surf, Y);
                        uint32_t *nrow = surf->lit_active ? surf->litbuf->normal + (size_t)(Y - surf->y0) * (size_t)px.w : NULL;
                        uint32_t *erow = (surf->lit_active && surf->lit_lg->has_emissive_blend)
                                             ? surf->litbuf->emissive + (size_t)(Y - surf->y0) * (size_t)px.w : NULL;
                        for (X = 0; X < px.w; X++) {
                            uint32_t q = srow[X];
                            if (q != 0) {
                                composite_layer_px(surf, &drow[X], q, a, d->blend);
                                if (nrow != NULL && (double)(q >> 24) * a >= 128.0) {
                                    nrow[X] = PXL_FLAT_NORM;
                                    if (erow != NULL)
                                        erow[X] = 0;
                                }
                            }
                        }
                    }
                    free(buf);
                    continue;
                }
            }
            collect(&d->kids, &m, a, f, m_mul, surf, next_clip, iso_depth, cur_lg);
        } else {
            Part p;
            if (place(d, &m, a, f, m_mul, &p) && (clip == NULL || clip_part(&p, clip))) {
                p.lit_id = cur_lg != NULL ? 0 : -1;
                p.mat_id = (cur_lg != NULL && d->lit != NULL)
                               ? pxl_litgroup_add_mat(cur_lg, d->lit->spec_str, d->lit->spec_tier, d->lit->emissive)
                               : 0;
                if (surf->lit_active && (p.blend == BLEND_ADD || p.blend == BLEND_SCREEN)) {
                    Surf esurf;
                    memset(&esurf, 0, sizeof esurf);
                    esurf.base = surf->litbuf->emissive;
                    esurf.y0 = surf->y0;
                    esurf.layer = 1;
                    draw_clip(&esurf, &p, clip, 0, px.h - 1, &scratch[0]);
                } else
                    draw_clip(surf, &p, clip, 0, px.h - 1, &scratch[0]);
            }
        }
    }
}

static void collect_all(uint32_t *direct) {
    Surf root;
    int k;
    memset(&root, 0, sizeof root);
    root.base = direct;
    root.y0 = 0;
    root.layer = 0;
    stat_lights = stat_occs = stat_quads = stat_lit_groups = 0;
    stat_lit_fb = 1;
    for (k = 0; k < nroots(); k++) {
        const Stage *s = root_at(k);
        if (!s->shown)
            continue;
        if (stage_moved(s)) {
            Mat m = stage_mat(s);
            collect(&s->kids, &m, s->alpha, NOTINT, 0xFFFFFFFFu, &root, NULL, 0, NULL);
        } else
            collect(&s->kids, NULL, s->alpha, NOTINT, 0xFFFFFFFFu, &root, NULL, 0, NULL);
    }
}

static int bin_parts(int nbands) {
    /* the bands' parts (band_first, band_parts); 0: no memory */
    size_t k, total = 0;
    int b;
    if ((size_t)nbands + 1 > cap_first) {
        size_t *q = (size_t *)realloc(band_first, ((size_t)nbands + 1) * sizeof(size_t));
        if (q == NULL)
            return 0;
        band_first = q;
        cap_first = (size_t)nbands + 1;
    }
    for (b = 0; b <= nbands; b++)
        band_first[b] = 0;
    for (k = 0; k < nparts; k++) {              /* (place_at: 0 <= Y0, Y1 < px.h; Y1 < 0: skipped) */
        int b0, b1;
        if (parts[k].Y1 < 0)
            continue;
        b0 = (int)(parts[k].Y0 / BAND);
        b1 = (int)(parts[k].Y1 / BAND);
        for (b = b0; b <= b1; b++)
            band_first[b + 1]++;
        total += b1 >= b0 ? (size_t)(b1 - b0 + 1) : 0;
    }
    if (total > cap_bparts) {
        size_t cap = cap_bparts < 1024 ? 1024 : cap_bparts, *q;
        while (cap < total)
            cap *= 2;
        q = (size_t *)realloc(band_parts, cap * sizeof(size_t));
        if (q == NULL)
            return 0;
        band_parts = q;
        cap_bparts = cap;
    }
    for (b = 0; b < nbands; b++)                /* band_first[b]: where band b's start */
        band_first[b + 1] += band_first[b];
    for (k = 0; k < nparts; k++) {              /* (band_first[b] moves on to the end of band b's) */
        int b0, b1;
        if (parts[k].Y1 < 0)
            continue;
        b0 = (int)(parts[k].Y0 / BAND);
        b1 = (int)(parts[k].Y1 / BAND);
        for (b = b0; b <= b1; b++)
            band_parts[band_first[b]++] = k;
    }
    for (b = nbands; b > 0; b--)                /* (back to the starts) */
        band_first[b] = band_first[b - 1];
    band_first[0] = 0;
    return 1;
}

static inline void exec_part(Surf *stack, int *sp, const Part *p, int64_t ylo, int64_t yhi, int w) {
    if (p->op == OP_DRAW) {
        const Surf *cur_s = &stack[*sp];
        uint64_t t0 = px.profile && cur_s->lit_active ? pxl_tick() : 0;    /* (SOFIA_PIXEL_PROFILE: G-buffer) */
        if (cur_s->lit_active && (p->blend == BLEND_ADD || p->blend == BLEND_SCREEN)) {
            Surf esurf;
            memset(&esurf, 0, sizeof esurf);
            esurf.base = cur_s->litbuf->emissive;
            esurf.y0 = cur_s->y0;
            esurf.layer = 1;
            draw_clip(&esurf, p, p->clip >= 0 ? &clips[p->clip] : NULL, ylo, yhi, &scratch[w]);
        } else {
            draw_clip(cur_s, p, p->clip >= 0 ? &clips[p->clip] : NULL, ylo, yhi, &scratch[w]);
        }
        if (t0 != 0)
            scratch[w].litbuf.prof[PXL_PROF_GBUF] += pxl_tick() - t0;
    } else if (p->op == OP_LIT_BEGIN) {
        int64_t r0 = p->Y0 > ylo ? p->Y0 : ylo, r1 = p->Y1 < yhi ? p->Y1 : yhi;
        const PxlLitGroup *lg = &lit_groups[p->lit_id];
        Surf *dst = &stack[++(*sp)];
        uint64_t t0 = px.profile ? pxl_tick() : 0;
        memset(dst, 0, sizeof *dst);
        dst->base = scratch[w].litbuf.albedo;
        dst->y0 = ylo;
        dst->layer = 1;
        dst->litbuf = &scratch[w].litbuf;
        dst->lit_lg = lg;
        dst->lit_active = 1;
        if (r0 <= r1 && p->X0 <= p->X1)
            pxl_band_begin(&scratch[w].litbuf, (int)ylo, (int)r0, (int)r1, p->X0, p->X1, lg->has_emissive_blend);
        if (t0 != 0)
            scratch[w].litbuf.prof[PXL_PROF_GBUF] += pxl_tick() - t0;
    } else if (p->op == OP_LIT_END) {
        int64_t Y, r0 = p->Y0 > ylo ? p->Y0 : ylo, r1 = p->Y1 < yhi ? p->Y1 : yhi;
        const Surf *src = &stack[(*sp)--];
        const Surf *dst = &stack[*sp];
        const PxlLitGroup *lg = &lit_groups[p->lit_id];
        if (r0 <= r1 && p->X0 <= p->X1) {
            uint64_t t0;
            pxl_shade_band(lg, src->litbuf, (int)ylo, (int)r0, (int)r1, p->X0, p->X1);
            t0 = px.profile ? pxl_tick() : 0;
            for (Y = r0; Y <= r1; Y++) {
                const uint32_t *srow = ROWP(src, Y);
                uint32_t *drow = ROWP(dst, Y);
                composite_lit_row(dst, drow, srow, p->X0, p->X1, p->alpha, p->blend);
            }
            if (t0 != 0)
                scratch[w].litbuf.prof[PXL_PROF_LITCOMP] += pxl_tick() - t0;
        }
    } else if (p->op == OP_LAYER_BEGIN) {
        int64_t Y, r0 = p->Y0 > ylo ? p->Y0 : ylo, r1 = p->Y1 < yhi ? p->Y1 : yhi;
        Surf *dst = &stack[++(*sp)];
        memset(dst, 0, sizeof *dst);
        dst->base = scratch[w].layers[*sp - 1];
        dst->y0 = ylo;
        dst->layer = 1;
        if (r0 <= r1 && p->X0 <= p->X1) {
            size_t bytes = (size_t)(p->X1 - p->X0 + 1) * sizeof(uint32_t);
            for (Y = r0; Y <= r1; Y++)
                memset(ROWP(dst, Y) + p->X0, 0, bytes);
        }
    } else {                                    /* OP_LAYER_END */
        int64_t Y, X, r0 = p->Y0 > ylo ? p->Y0 : ylo, r1 = p->Y1 < yhi ? p->Y1 : yhi;
        const Surf *src = &stack[(*sp)--];
        const Surf *dst = &stack[*sp];
        if (r0 <= r1 && p->X0 <= p->X1) {
            for (Y = r0; Y <= r1; Y++) {
                const uint32_t *srow = ROWP(src, Y);
                uint32_t *drow = ROWP(dst, Y);
                uint32_t *nrow = dst->lit_active ? dst->litbuf->normal + (size_t)(Y - dst->y0) * (size_t)px.w : NULL;
                uint32_t *erow = (dst->lit_active && dst->lit_lg->has_emissive_blend)
                                     ? dst->litbuf->emissive + (size_t)(Y - dst->y0) * (size_t)px.w : NULL;
                for (X = p->X0; X <= p->X1; X++) {
                    uint32_t q = srow[X];
                    if (q != 0) {
                        composite_layer_px(dst, &drow[X], q, p->alpha, p->blend);
                        if (nrow != NULL && (double)(q >> 24) * p->alpha >= 128.0) {
                            nrow[X] = PXL_FLAT_NORM;
                            if (erow != NULL)
                                erow[X] = 0;
                        }
                    }
                }
            }
        }
    }
}

static void draw_band(void *ctx, int b, int w) {
    /* band b, by worker w (its two rows + per-band layer stack) */
    uint32_t *out = (uint32_t *)ctx;
    int64_t ylo = (int64_t)b * BAND, yhi = ylo + BAND - 1 < px.h - 1 ? ylo + BAND - 1 : px.h - 1, Y;
    size_t k, n = (size_t)px.w;
    Surf stack[PX_ISO_MAX + 1];
    int sp = 0;
    uint64_t t0 = px.profile ? pxl_tick() : 0;
    memset(&stack[0], 0, sizeof stack[0]);
    stack[0].base = out;
    stack[0].y0 = 0;
    stack[0].layer = 0;
    for (Y = ylo; Y <= yhi; Y++) {
        uint32_t *row = out + (size_t)Y * n;
        for (k = 0; k < n; k++)
            row[k] = px.background;
    }
    if (binned)
        for (k = band_first[b]; k < band_first[b + 1]; k++)
            exec_part(stack, &sp, &parts[band_parts[k]], ylo, yhi, w);
    else
        for (k = 0; k < nparts; k++) {
            const Part *p = &parts[k];
            if (p->Y1 >= ylo && p->Y0 <= yhi)
                exec_part(stack, &sp, p, ylo, yhi, w);
        }
    if (t0 != 0)
        scratch[w].litbuf.prof[PXL_PROF_BAND] += pxl_tick() - t0;
}

/* ---------------------------------------------------------------- diagnostics (px_core.h) */

static uint64_t prof_main[PX_PROF_NMAIN];       /* ticks: the main thread's sections */
static uint64_t prof_band[PXL_PROF_N];          /* ticks: the drawing workers' sections, summed */
static uint64_t prof_pt;                        /* compose_frame: the last mark */
static uint64_t prof_t0, prof_ns0;              /* where the ticks and the clock were at px_diag_init */
static long prof_frames, prof_composes;
static double check_fails;
static uint64_t prof_cnt[PXL_CNT_N];            /* PXL_COUNT builds: the pixel counts, summed */

void px_diag_init(int profile, int plain, int check) {
    px.profile = profile != 0;
    diag_check = check != 0;
    diag_plain = plain != 0;
    pxl_configure(profile, check, plain);
    if (px.profile) {
        prof_t0 = pxl_tick();
        prof_ns0 = pxw_now();
    }
}

uint64_t px_prof_tick(void) { return pxl_tick(); }
void px_prof_add(int section, uint64_t ticks) { prof_main[section] += ticks; }
void px_prof_frame(void) { prof_frames++; }

static inline void prof_mark(int section) {
    if (px.profile) {
        uint64_t t = pxl_tick();
        prof_main[section] += t - prof_pt;
        prof_pt = t;
    }
}

static void prof_take(PxlBandBuf *b) {
    /* a worker's (or the fallback's) band numbers into the totals, and cleared */
    int k;
    for (k = 0; k < PXL_PROF_N; k++)
        prof_band[k] += b->prof[k];
    for (k = 0; k < PXL_CNT_N; k++)
        prof_cnt[k] += b->cnt[k];
    check_fails += (double)b->check_fail;
    memset(b->prof, 0, sizeof b->prof);
    memset(b->cnt, 0, sizeof b->cnt);
    b->check_fail = 0;
}

int px_diag_report(void) {
    if (px.profile) {
        static const char *const main_names[PX_PROF_NMAIN] = {
            "update+physics", "compose", "  flatten+place", "  lgrp_prep", "  bands (wall)",
            "  fallback (collect_all)", "crc32", "present"};
        static const int main_order[PX_PROF_NMAIN] = {
            PX_PROF_UPDATE, PX_PROF_COMPOSE, PX_PROF_FLATTEN, PX_PROF_PREP, PX_PROF_BANDS, PX_PROF_FALLBACK,
            PX_PROF_CRC, PX_PROF_PRESENT};
        static const char *const band_names[PXL_PROF_N] = {
            "shadow_hard", "shadow_soft", "shade_dir", "shade_point", "shade_spot", "combine",
            "shade_other (band setup, ambient, debug views)", "gbuf_raster", "lit_composite", "(band total)"};
        static const int band_order[] = {
            PXL_PROF_GBUF, PXL_PROF_SH_HARD, PXL_PROF_SH_SOFT, PXL_PROF_DIR, PXL_PROF_POINT, PXL_PROF_SPOT,
            PXL_PROF_COMBINE, PXL_PROF_SHADE_OTHER, PXL_PROF_LITCOMP};
        uint64_t t1 = pxl_tick(), ns1 = pxw_now(), known = 0;
        double per_ms = (ns1 > prof_ns0 && t1 > prof_t0) ? (double)(t1 - prof_t0) / ((double)(ns1 - prof_ns0) / 1e6) : 0.0;
        double nf = prof_frames > 0 ? (double)prof_frames : 1.0;
        size_t k;
        if (per_ms <= 0.0)
            per_ms = 1e6;                       /* (no clock to compare with: ticks taken as ns) */
        fprintf(stderr, "pixel profile: %ld frames (%ld composed), %d drawing workers, light fast paths %s, "
                "simd %s, %.3f ticks/ns\n", prof_frames, prof_composes, pxw_workers(), diag_plain ? "off" : "on",
                pxl_simd_active() ? "avx2" : "scalar", per_ms / 1e6);
        fprintf(stderr, "  %-48s %12s %10s\n", "section (main thread, wall)", "total ms", "ms/frame");
        for (k = 0; k < PX_PROF_NMAIN; k++) {
            uint64_t v = prof_main[main_order[k]];
            if (main_order[k] == PX_PROF_PRESENT && v == 0)
                fprintf(stderr, "  %-48s %12s %10s\n", main_names[k], "-", "-");
            else
                fprintf(stderr, "  %-48s %12.3f %10.4f\n", main_names[k], (double)v / per_ms, (double)v / per_ms / nf);
        }
        fprintf(stderr, "  %-48s %12s %10s\n", "band work (drawing workers' CPU, summed)", "total ms", "ms/frame");
        for (k = 0; k < sizeof band_order / sizeof band_order[0]; k++) {
            uint64_t v = prof_band[band_order[k]];
            known += v;
            fprintf(stderr, "  %-48s %12.3f %10.4f\n", band_names[band_order[k]], (double)v / per_ms,
                    (double)v / per_ms / nf);
        }
        if (prof_band[PXL_PROF_BAND] >= known)
            fprintf(stderr, "  %-48s %12.3f %10.4f\n", "other (unlit drawing, layers, background)",
                    (double)(prof_band[PXL_PROF_BAND] - known) / per_ms,
                    (double)(prof_band[PXL_PROF_BAND] - known) / per_ms / nf);
        fprintf(stderr, "  %-48s %12.3f %10.4f\n", "total band work", (double)prof_band[PXL_PROF_BAND] / per_ms,
                (double)prof_band[PXL_PROF_BAND] / per_ms / nf);
        if (PXL_COUNT) {
            static const char *const cnt_names[PXL_CNT_N] = {
                "cnt row: span px", "cnt row: albedo+visible px", "cnt row: inside radius px",
                "cnt row: att>0 px", "cnt row: 3D distance px", "cnt row: lit px (w8>0)",
                "cnt row: spec isqrt+div px", "cnt soft: outer span px", "cnt soft: umbra fill px",
                "cnt soft: penumbra px", "cnt soft: point_in_soft_body calls",
                "cnt soft: band Y-overlap cand", "cnt soft: band X-cull rej",
                "cnt soft: row DDA tests", "cnt soft: row DDA misses",
                "cnt soft: Opt D attempts", "cnt soft: Opt D hits",
                "cnt soft: penumbra spans", "cnt soft: check_body spans",
                "cnt soft: do_fade spans", "cnt soft: fast spans < 8px",
                "cnt soft: one_side px", "cnt soft: AVX2 soft px"};
            fprintf(stderr, "  %-48s %12s %10s\n", "pixel counts (PXL_COUNT build)", "total", "per frame");
            for (k = 0; k < PXL_CNT_N; k++)
                fprintf(stderr, "  %-48s %12.0f %10.1f\n", cnt_names[k], (double)prof_cnt[k],
                        (double)prof_cnt[k] / nf);
        }
    }
    if (diag_check)
        fprintf(stderr, "pixel light check: %.0f pixel(s) a fast path got wrong (light fast paths %s)\n", check_fails,
                diag_plain ? "off" : "on");
    return diag_check && check_fails > 0;
}

static void compose_frame(uint32_t *out);

void px_compose(uint32_t *out) {
    uint64_t t0 = 0;
    if (px.profile)
        prof_pt = t0 = pxl_tick();
    compose_frame(out);
    if (px.profile || diag_check) {
        int w;
        for (w = 0; w < PXW_MAX_WORKERS; w++)
            prof_take(&scratch[w].litbuf);
    }
    if (px.profile) {
        prof_main[PX_PROF_COMPOSE] += pxl_tick() - t0;
        prof_composes++;
    }
}

static void compose_frame(uint32_t *out) {
    size_t k;
    int b, nbands = (px.h + BAND - 1) / BAND, nworkers = 1, iso_needed = 0;
    int any_spec = 0, any_em = 0;
    double work = (double)px.w * px.h;
    cspan_init();
    ndraw_items = 0;
    ncollect_mats = 0;
    nclips = 0;
    nclip_runs = 0;
    nparts = 0;
    nlit_groups = 0;
    parts_short = px.force_fallback ? 1 : 0;
    max_iso_depth = 0;
    stat_lights = stat_occs = stat_quads = stat_lit_groups = stat_lit_fb = 0;
    if (!parts_short)
        flatten_all();
    for (b = 0; b < nclips; b++)                /* (clips[] has its last place now) */
        clips[b].up = clips[b].upi >= 0 ? &clips[clips[b].upi] : NULL;
    if (!parts_short && ndraw_items > capparts) {
        size_t cap = capparts < 256 ? 256 : capparts;
        Part *np;
        while (cap < ndraw_items)
            cap *= 2;
        np = (Part *)realloc(parts, cap * sizeof(Part));
        if (np == NULL)
            parts_short = 1;
        else {
            parts = np;
            capparts = cap;
        }
    }
    if (parts_short) {                          /* (no memory for the parts, or SOFIA_PIXEL_FORCE_FALLBACK) */
        size_t i, n = (size_t)px.w * (size_t)px.h;
        for (i = 0; i < n; i++)
            out[i] = px.background;
        collect_all(out);
        prof_mark(PX_PROF_FALLBACK);
        return;
    }
    if (ndraw_items >= 256 && pxw_workers() > 1) {
        int ntasks = (int)((ndraw_items + 127) / 128), nw = pxw_workers();
        if (nw > ntasks)
            nw = ntasks;
        nparts = ndraw_items;
        pxw_parallel(place_chunk, NULL, ntasks, nw);
    } else {
        for (k = 0; k < ndraw_items; k++)
            nparts += (size_t)place_clipped(&draw_items[k], &parts[nparts]);
    }
    prof_mark(PX_PROF_FLATTEN);
    if (max_iso_depth > 0) {
        iso_needed = resolve_layer_boxes();
        if (iso_needed < 0) {
            size_t i, n = (size_t)px.w * (size_t)px.h;
            for (i = 0; i < n; i++)
                out[i] = px.background;
            collect_all(out);
            prof_mark(PX_PROF_FALLBACK);
            return;
        }
    }
    for (b = 0; b < nlit_groups; b++) {
        if (lit_groups[b].gx0 <= lit_groups[b].gx1) {
            pxl_prepare_group(&lit_groups[b], px.w, px.h);
            stat_lights += lit_groups[b].nlights;
            stat_occs += lit_groups[b].noccs;
            stat_quads += lit_groups[b].nquads;
            stat_lit_groups++;
            if (lit_groups[b].has_spec) any_spec = 1;
            if (lit_groups[b].has_emissive_blend) any_em = 1;
        }
    }
    binned = bin_parts(nbands);
    for (k = 0; k < nparts && work < ONE_WORKER; k++)
        if (parts[k].Y1 >= 0)
            work += (double)(parts[k].X1 - parts[k].X0 + 1) * (double)(parts[k].Y1 - parts[k].Y0 + 1);
    if (stat_lit_groups > 0 && stat_lights > 0)
        work = ONE_WORKER;
    if (work >= ONE_WORKER) {
        nworkers = pxw_workers();
        if (nworkers > nbands)
            nworkers = nbands;
    }
    if (iso_needed > 0 && !ensure_layer_bufs(nworkers, iso_needed)) {
        size_t i, n = (size_t)px.w * (size_t)px.h;
        for (i = 0; i < n; i++)
            out[i] = px.background;
        collect_all(out);
        prof_mark(PX_PROF_FALLBACK);
        return;
    }
    if (stat_lit_groups > 0) {
        int w;
        for (w = 0; w < nworkers; w++) {
            if (!pxl_band_ensure(&scratch[w].litbuf, px.w, BAND, any_spec, any_em)) {
                size_t i, n = (size_t)px.w * (size_t)px.h;
                for (i = 0; i < n; i++)
                    out[i] = px.background;
                collect_all(out);
                prof_mark(PX_PROF_FALLBACK);
                return;
            }
        }
    }
    prof_mark(PX_PROF_PREP);
    if (nworkers > 1)
        pxw_parallel(draw_band, out, nbands, nworkers);
    else
        for (b = 0; b < nbands; b++)
            draw_band(out, b, 0);
    prof_mark(PX_PROF_BANDS);
}

static void compose_free(void) {
    int k;
    for (k = 0; k < caplit_groups; k++)
        pxl_litgroup_free(&lit_groups[k]);
    free(lit_groups);
    lit_groups = NULL;
    nlit_groups = caplit_groups = 0;
    free(draw_items);
    draw_items = NULL;
    ndraw_items = capdraw_items = 0;
    free(collect_mats);
    free(collect_trans);
    free(collect_clip);
    collect_mats = NULL;
    collect_trans = NULL;
    collect_clip = NULL;
    ncollect_mats = capcollect_mats = 0;
    free(clips);
    clips = NULL;
    nclips = capclips = 0;
    free(clip_runs);
    clip_runs = NULL;
    nclip_runs = capclip_runs = 0;
    free(band_first);
    free(band_parts);
    band_first = band_parts = NULL;
    cap_first = cap_bparts = 0;
}

/* ---------------------------------------------------------------- hit shapes, hits (규격.md 5.5)

   Every object with a size (not a Group) has a hit shape in its own coordinates: a Circle the circle of
   radius r + 0.5 (its points' disk), the others their point grid's box (getWidth() x getHeight()), both
   about the grid's center, which the anchor puts at ((0.5 - ax) W, (0.5 - ay) H) from the object's (0, 0).
   setHitBox(w, h [, dx, dy]) and setHitCircle(r [, dx, dy]) put another one, moved (dx, dy) from that
   center; resetHitShape() goes back.

   a.hits(b) asks whether the two shapes overlap where they are seen (world(): the parents, a wave, a
   transition): a box is its four corners (a parallelogram when a parent is scaled unevenly), a circle a
   circle while its scale is the same both ways, else the eight-cornered polygon on it. Touching is not
   overlapping. hitsPoint(x, y): the screen point in the object's coordinates, in the box (left and top
   edges in, right and bottom out, as a point of the grid) or the circle (an ellipse when scaled unevenly). */

enum { HIT_OWN, HIT_BOX, HIT_CIRCLE, HIT_POLY };
#define R2 0.70710678118654752440
static const double OCT[8][2] = {{1, 0}, {R2, R2}, {0, 1}, {-R2, R2}, {-1, 0}, {-R2, -R2}, {0, -1}, {R2, -R2}};

typedef struct Local {                  /* a hit shape in the object's own coordinates (its anchor (0, 0)) */
    int circle;
    double cx, cy, w, h, r;
    const HitPoly *poly;                /* not NULL: a polygon, its corners moved (cx, cy) (circle is 0) */
} Local;

static void hit_local(const Dobj *d, Local *s) {
    double W, H, ou, ov, ox, oy, gx, gy;
    size_of(d, &W, &H);
    grid_corner(d, &ou, &ov);
    ox = d->ax == 0.5 ? 0 : (d->ax - 0.5) * W;
    oy = d->ay == 0.5 ? 0 : (d->ay - 0.5) * H;
    gx = ou + W / 2 - ox;                       /* the grid's center */
    gy = ov + H / 2 - oy;
    s->poly = NULL;
    if (d->hitmode == HIT_POLY && d->hpoly != NULL) {
        s->circle = 0;
        s->cx = gx;
        s->cy = gy;
        s->w = s->h = s->r = 0;
        s->poly = d->hpoly;
    } else if (d->hitmode == HIT_OWN) {
        s->circle = d->kind == K_CIRCLE;
        s->cx = gx;
        s->cy = gy;
        s->w = W;
        s->h = H;
        s->r = d->r + 0.5;
    } else {
        s->circle = d->hitmode == HIT_CIRCLE;
        s->cx = gx + d->hdx;
        s->cy = gy + d->hdy;
        s->w = d->hw;
        s->h = d->hh;
        s->r = d->hr;
    }
}

typedef struct Hull {                   /* a hit shape on the screen: n 0 none, 1 a circle, else a polygon */
    int n;
    double x[8], y[8];
    double cx, cy, r;
} Hull;

static void hull_of(const Local *s, const Mat *m, Hull *h) {
    double det = m->a * m->d - m->b * m->c;
    int k;
    h->n = 0;
    if (!(isfinite(det) && det != 0 && isfinite(m->tx) && isfinite(m->ty)))
        return;                                 /* (a scale of 0: no shape) */
    if (s->circle) {
        double ca = m->a * m->a + m->c * m->c, cb = m->b * m->b + m->d * m->d, dot = m->a * m->b + m->c * m->d;
        if (!(s->r > 0 && s->r < HUGE_VAL))
            return;
        if (fabs(ca - cb) <= 1e-9 * (ca + cb) && fabs(dot) <= 1e-9 * (ca + cb)) {
            h->cx = m->a * s->cx + m->b * s->cy + m->tx;
            h->cy = m->c * s->cx + m->d * s->cy + m->ty;
            h->r = s->r * sqrt(ca);
            h->n = isfinite(h->cx) && isfinite(h->cy) && isfinite(h->r) ? 1 : 0;
            return;
        }
        for (k = 0; k < 8; k++) {
            double u = s->cx + s->r * OCT[k][0], v = s->cy + s->r * OCT[k][1];
            h->x[k] = m->a * u + m->b * v + m->tx;
            h->y[k] = m->c * u + m->d * v + m->ty;
        }
        h->n = 8;
    } else if (s->poly != NULL) {
        /* the corners as they are: an affine map keeps a convex polygon convex (turned the other way round when
           the scale flips, which polys_apart and circle_poly do not mind) */
        for (k = 0; k < s->poly->n; k++) {
            double u = s->cx + s->poly->x[k], v = s->cy + s->poly->y[k];
            h->x[k] = m->a * u + m->b * v + m->tx;
            h->y[k] = m->c * u + m->d * v + m->ty;
        }
        h->n = s->poly->n;
    } else {
        static const double SX[4] = {-1, 1, 1, -1}, SY[4] = {-1, -1, 1, 1};
        if (!(s->w > 0 && s->h > 0 && s->w < HUGE_VAL && s->h < HUGE_VAL))
            return;
        for (k = 0; k < 4; k++) {
            double u = s->cx + SX[k] * s->w / 2, v = s->cy + SY[k] * s->h / 2;
            h->x[k] = m->a * u + m->b * v + m->tx;
            h->y[k] = m->c * u + m->d * v + m->ty;
        }
        h->n = 4;
    }
    for (k = 0; k < h->n; k++)
        if (!(isfinite(h->x[k]) && isfinite(h->y[k]))) {
            h->n = 0;
            return;
        }
}

static void project(const Hull *p, double nx, double ny, double *lo, double *hi) {
    int k;
    *lo = *hi = p->x[0] * nx + p->y[0] * ny;
    for (k = 1; k < p->n; k++) {
        double t = p->x[k] * nx + p->y[k] * ny;
        *lo = t < *lo ? t : *lo;
        *hi = t > *hi ? t : *hi;
    }
}

static int polys_apart(const Hull *p, const Hull *q) {
    /* an edge normal of p that separates them (touching counts as apart) */
    int i;
    for (i = 0; i < p->n; i++) {
        int j = (i + 1) % p->n;
        double nx = -(p->y[j] - p->y[i]), ny = p->x[j] - p->x[i], a0, a1, b0, b1;
        if (nx == 0 && ny == 0)
            continue;
        project(p, nx, ny, &a0, &a1);
        project(q, nx, ny, &b0, &b1);
        if (a1 <= b0 || b1 <= a0)
            return 1;
    }
    return 0;
}

static int circle_poly(const Hull *c, const Hull *p) {
    /* the center inside the polygon, or nearer an edge than the radius */
    double area = 0, best = HUGE_VAL;
    int i, in = 1;
    for (i = 0; i < p->n; i++) {
        int j = (i + 1) % p->n;
        area += p->x[i] * p->y[j] - p->x[j] * p->y[i];
    }
    for (i = 0; i < p->n; i++) {
        int j = (i + 1) % p->n;
        double ex = p->x[j] - p->x[i], ey = p->y[j] - p->y[i], wx = c->cx - p->x[i], wy = c->cy - p->y[i];
        double cross = ex * wy - ey * wx, ee = ex * ex + ey * ey, t = ee > 0 ? (wx * ex + wy * ey) / ee : 0, dx, dy;
        if (!(area > 0 ? cross > 0 : cross < 0))
            in = 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        dx = wx - t * ex;
        dy = wy - t * ey;
        if (dx * dx + dy * dy < best)
            best = dx * dx + dy * dy;
    }
    return in || best < c->r * c->r;
}

static void hull_less(Hull *h, double ox, double oy) {
    int k;
    if (h->n == 1) {
        h->cx -= ox;
        h->cy -= oy;
        return;
    }
    for (k = 0; k < h->n; k++) {
        h->x[k] -= ox;
        h->y[k] -= oy;
    }
}

static int hulls_overlap(const Hull *p0, const Hull *q0) {
    /* (both moved first so that p's first point is (0, 0): far from the screen's origin, products of big
       coordinates would round away the small differences that decide) */
    Hull pp = *p0, qq = *q0;
    const Hull *p = &pp, *q = &qq;
    double ox, oy;
    if (p->n == 0 || q->n == 0)
        return 0;
    ox = p->n == 1 ? p->cx : p->x[0];
    oy = p->n == 1 ? p->cy : p->y[0];
    hull_less(&pp, ox, oy);
    hull_less(&qq, ox, oy);
    if (p->n == 1 && q->n == 1) {
        double dx = p->cx - q->cx, dy = p->cy - q->cy, rr = p->r + q->r;
        return dx * dx + dy * dy < rr * rr;
    }
    if (p->n == 1)
        return circle_poly(p, q);
    if (q->n == 1)
        return circle_poly(q, p);
    return !polys_apart(p, q) && !polys_apart(q, p);
}

static int seen_hull(const Dobj *d, Hull *h) {
    Local s;
    Mat m = world(d);
    hit_local(d, &s);
    hull_of(&s, &m, h);
    return h->n > 0;
}

static int can_hit(const Dobj *d) {
    /* on the screen and in a scene (or layer) that is shown */
    return d->ref > 0 && scene_of(d)->shown;
}

static void m_hits(sf_Call *c) {
    Dobj *a = me(c), *b = (Dobj *)sf_objdata(sf_arg(c, 0));
    Stage *sa, *sb;
    Hull ha, hb;
    if (b == NULL || b->magic != MAGIC) {
        char got[48];
        got_text(sf_arg(c, 0), got, sizeof got);
        sf_error(c, "argument 1 of %s.hits must be a display object of pixel (got %s)", name_of(a), got);
    }
    if (b->kind == K_GROUP)
        sf_error(c, "argument 1 of %s.hits is a Group, which has no shape of its own; ask its children",
                 name_of(a));
    if (b->kind == K_LIGHT || b->kind == K_OCCLUDER)
        sf_error(c, "argument 1 of %s.hits is a %s, which has no shape of its own",
                 name_of(a), name_of(b));
    if (a == b || !can_hit(a) || !can_hit(b)) {
        sf_retbool(c, 0);
        return;
    }
    sa = scene_of(a);
    sb = scene_of(b);
    if (sa != sb && !is_layer(sa) && !is_layer(sb)) {
        sf_retbool(c, 0);                       /* (two scenes, as in a transition) */
        return;
    }
    sf_retbool(c, seen_hull(a, &ha) && seen_hull(b, &hb) && hulls_overlap(&ha, &hb));
}

static int poly_holds(const HitPoly *p, double u, double v) {
    /* the point (u, v), in the polygon's own coordinates, is in the convex polygon p: on the inner side of every
       edge, and on an edge's line only when that edge's outward normal points left or straight up. That is the
       box's rule (left and top sides in, right and bottom out), so a polygon of a box's four corners holds the
       same points as setHitBox, and a corner is in only when both its edges are in */
    double area = 0, sgn;
    int k;
    for (k = 0; k < p->n; k++) {
        int j = (k + 1) % p->n;
        area += p->x[k] * p->y[j] - p->x[j] * p->y[k];
    }
    sgn = area > 0 ? 1 : -1;
    for (k = 0; k < p->n; k++) {
        int j = (k + 1) % p->n;
        double ex = p->x[j] - p->x[k], ey = p->y[j] - p->y[k], side;
        if (ex == 0 && ey == 0)
            continue;
        side = sgn * (ex * (v - p->y[k]) - ey * (u - p->x[k]));
        if (side < 0)
            return 0;
        if (side == 0) {
            double nx = sgn * ey, ny = -sgn * ex;       /* outward */
            if (!(nx < 0 || (nx == 0 && ny < 0)))
                return 0;
        }
    }
    return 1;
}

static int holds_point(const Dobj *d, const Mat *m, double X, double Y) {
    /* d's hit shape, d drawn with m (world(d)), holds the screen's point (X, Y): hitsPoint, and presses */
    double u, v;
    Local s;
    Inv iv;
    if (!invert(m, &iv))
        return 0;
    back(&iv, X, Y, &u, &v);
    hit_local(d, &s);
    u -= s.cx;
    v -= s.cy;
    if (s.poly != NULL)
        return poly_holds(s.poly, u, v);
    if (s.circle)
        return s.r > 0 && u * u + v * v < s.r * s.r;
    return s.w > 0 && s.h > 0 && u >= -s.w / 2 && u < s.w / 2 && v >= -s.h / 2 && v < s.h / 2;
}

static void m_hitsPoint(sf_Call *c) {
    Dobj *d = me(c);
    double X = sf_num(c, 0), Y = sf_num(c, 1);
    Mat m;
    if (!can_hit(d)) {
        sf_retbool(c, 0);
        return;
    }
    m = world(d);
    sf_retbool(c, holds_point(d, &m, X, Y));
}

static double size_arg(sf_Call *c, int i) {
    double v = sf_num(c, i);
    if (!(v >= 0 && v < HUGE_VAL))
        sf_argerror(c, i, "must be 0 or more and less than math.HUGE");
    return v;
}

static double offset_arg(sf_Call *c, int i) {
    double v;
    if (sf_isnil(c, i))
        return 0;
    v = sf_num(c, i);
    if (!(v > -HUGE_VAL && v < HUGE_VAL))
        sf_argerror(c, i, "must not be nan or math.HUGE");
    return v;
}

static void m_setHitBox(sf_Call *c) {
    Dobj *d = me(c);
    double w = size_arg(c, 0), h = size_arg(c, 1), dx = offset_arg(c, 2), dy = offset_arg(c, 3);
    d->hitmode = HIT_BOX;
    d->hw = w;
    d->hh = h;
    d->hdx = dx;
    d->hdy = dy;
    d->shape_gen++;
    ret_self(c);
}

static void m_setHitCircle(sf_Call *c) {
    Dobj *d = me(c);
    double r = size_arg(c, 0), dx = offset_arg(c, 1), dy = offset_arg(c, 2);
    d->hitmode = HIT_CIRCLE;
    d->hr = r;
    d->hdx = dx;
    d->hdy = dy;
    d->shape_gen++;
    ret_self(c);
}

#define HITPOLY_FAR 1e9                 /* corners within this of the grid's center: products of them stay far from overflow */
#define HITPOLY_TOL 1e-9                /* a turn this small, against the lengths of its two edges, is straight */

static void m_setHitPolygon(sf_Call *c) {
    /* setHitPolygon({{x, y}, ...}): a convex polygon of 3 to 8 corners, as given from the center of the point grid.
       Box2D's hull would quietly turn a dented one into its hull, so what is not convex is an error here */
    Dobj *d = me(c);
    sf_Value v = sf_arg(c, 0);
    const char *nm = name_of(d);
    double x[HITPOLY_MAX], y[HITPOLY_MAX], area = 0, ref = 0, turn = 0, sgn;
    size_t n, k;
    char got[48];
    if (sf_type(v) != SF_TYPE_LIST) {
        got_text(v, got, sizeof got);
        sf_error(c, "argument 1 of %s.setHitPolygon must be a list of 3 to %d points like {x, y} (got %s)", nm,
                 HITPOLY_MAX, got);
    }
    n = sf_listlen(v);
    if (n < 3 || n > HITPOLY_MAX)
        sf_error(c, "argument 1 of %s.setHitPolygon must have 3 to %d points (got %lu)", nm, HITPOLY_MAX,
                 (unsigned long)n);
    for (k = 0; k < n; k++) {
        sf_Value p = sf_listget(v, k), px_ = sf_listget(p, 0), py_ = sf_listget(p, 1);
        if (sf_type(p) != SF_TYPE_LIST || sf_listlen(p) != 2 || sf_type(px_) != SF_TYPE_NUM
            || sf_type(py_) != SF_TYPE_NUM || !isfinite(sf_tonumber(px_)) || !isfinite(sf_tonumber(py_))) {
            if (sf_type(p) == SF_TYPE_LIST && sf_listlen(p) == 2)     /* (the number that is not one) */
                got_text(sf_type(px_) == SF_TYPE_NUM && isfinite(sf_tonumber(px_)) ? py_ : px_, got, sizeof got);
            else if (sf_type(p) == SF_TYPE_LIST)
                snprintf(got, sizeof got, "a list of %lu", (unsigned long)sf_listlen(p));
            else
                got_text(p, got, sizeof got);
            sf_error(c, "point %lu of %s.setHitPolygon must be {x, y}, two numbers (got %s)", (unsigned long)k, nm,
                     got);
        }
        x[k] = sf_tonumber(px_) + 0.0;                    /* (+ 0.0: no -0) */
        y[k] = sf_tonumber(py_) + 0.0;
        if (!(fabs(x[k]) <= HITPOLY_FAR && fabs(y[k]) <= HITPOLY_FAR))
            sf_error(c, "point %lu of %s.setHitPolygon must be within 1e9 of the center (got {%g, %g})",
                     (unsigned long)k, nm, x[k], y[k]);
    }
    for (k = 0; k < n; k++) {
        size_t j = (k + 1) % n;
        if (x[k] == x[j] && y[k] == y[j])
            sf_error(c, "points %lu and %lu of %s.setHitPolygon are the same point", (unsigned long)k,
                     (unsigned long)j, nm);
        area += x[k] * y[j] - x[j] * y[k];
        ref += fabs(x[k] * y[j]) + fabs(x[j] * y[k]);
    }
    if (!(fabs(area) > 1e-12 * ref))
        sf_error(c, "argument 1 of %s.setHitPolygon must be a polygon with an area (its points are on one line, "
                    "or its edges cross)", nm);
    sgn = area > 0 ? 1 : -1;
    for (k = 0; k < n; k++) {
        /* at corner k: the turn from the edge before to the edge after must go the polygon's way (a straight
           continuation is fine; doubling back is not), and the turns must add up to one round (no star) */
        size_t i = (k + n - 1) % n, j = (k + 1) % n;
        double ax = x[k] - x[i], ay = y[k] - y[i], bx = x[j] - x[k], by = y[j] - y[k];
        double cross = sgn * (ax * by - ay * bx), dot = ax * bx + ay * by, len = hypot(ax, ay) * hypot(bx, by);
        if (cross < -HITPOLY_TOL * len)
            sf_error(c, "argument 1 of %s.setHitPolygon must be a convex polygon (point %lu turns the other way)",
                     nm, (unsigned long)k);
        if (cross <= HITPOLY_TOL * len && dot < 0)
            sf_error(c, "argument 1 of %s.setHitPolygon must be a convex polygon (it doubles back at point %lu)",
                     nm, (unsigned long)k);
        turn += atan2(cross, dot);
    }
    if (fabs(turn - 2 * 3.14159265358979323846) > 1e-6)
        sf_error(c, "argument 1 of %s.setHitPolygon must be a convex polygon (it goes around more than once)", nm);
    if (d->hpoly == NULL) {
        d->hpoly = (HitPoly *)malloc(sizeof(HitPoly));
        if (d->hpoly == NULL)
            sf_error(c, "not enough memory");
    }
    d->hpoly->n = (int)n;
    for (k = 0; k < n; k++) {
        d->hpoly->x[k] = x[k];
        d->hpoly->y[k] = y[k];
    }
    d->hitmode = HIT_POLY;
    d->shape_gen++;
    ret_self(c);
}

static void m_getHitParts(sf_Call *c) {
    /* a new list of the hit shape's convex parts, each a list of {x, y} as given to setHitPolygon: {{{x, y}, ...}}
       (one part for now); nil when the hit shape is not a polygon */
    sf_State *S = sf_state(c);
    const Dobj *d = me(c);
    int k;
    if (d->hitmode != HIT_POLY || d->hpoly == NULL) {
        sf_retnil(c);
        return;
    }
    sf_pushlist(S);
    sf_pushlist(S);
    for (k = 0; k < d->hpoly->n; k++) {
        sf_pushlist(S);
        sf_pushnum(S, d->hpoly->x[k]);
        sf_append(S);
        sf_pushnum(S, d->hpoly->y[k]);
        sf_append(S);
        sf_append(S);
    }
    sf_append(S);
    sf_ret(c, sf_at(S, -1));
}

static void m_resetHitShape(sf_Call *c) {
    Dobj *d = me(c);
    d->hitmode = HIT_OWN;
    d->shape_gen++;
    ret_self(c);
}

/* ---------------------------------------------------------------- objects that are pressed (규격.md 4.2)

   A class's onTap(e) and onTouch(e) (Sofia methods, seen when the object is made, as update). A press of the
   mouse's left button or of a finger goes to the top object drawn there (ui, the scenes shown, bg; each list
   from its end, a group's children before it) that has one of them and whose hit shape holds the point (as
   hitsPoint), of those shown: it and its parents not hidden, alpha above 0, no scale 0 (the effects do not
   count). A group with one gets a press on its shown children that none of them takes. During a transition
   only the ui layer's objects get presses. A group's clip (6.6) is seen as drawn: a point it does not let show
   presses nothing in it. An object with onTouch keeps its press: the moves and the release go to it wherever
   they are, until it can no longer get them ('cancel', once) or it is removed (nothing).
   Called after the movement step and the physics' events, before pixel.run's function (규격.md 7장). */

static void press_drop(const Dobj *d) {
    /* (take_off) d's presses go to nobody now, without a call */
    int k;
    for (k = 0; k < NPRESSES; k++)
        if (presses[k].d == d)
            presses[k].d = NULL;
}

static int looks_shown(const Dobj *d) {
    /* its own part of being shown for presses: not hidden, alpha above 0, no scale 0 (no effect counts) */
    return !d->hidden && d->alpha > 0 && d->sx != 0 && d->sy != 0;
}

static int takes_presses(const Stage *s) {
    /* a scene or layer whose objects get presses now */
    return s->shown && (!tr.running || s == &uilayer);
}

static int can_press(const Dobj *d) {
    /* d gets presses now: on the screen, it and its parents shown, in a scene or layer that takes them */
    const Dobj *p;
    if (d->ref <= 0)
        return 0;
    for (p = d; p != NULL; p = p->parent)
        if (!looks_shown(p))
            return 0;
    return takes_presses(scene_of(d));
}

static Mat under(const Mat *pm, const Dobj *d) {
    /* world(d) from its parent's (pm; NULL: d is in a scene's list and the scene does not move): the same
       products in the same order, so the same numbers */
    Mat l = local(d);
    return pm != NULL ? times(pm, &l) : l;
}

static int clip_lets(const Dobj *g, const Mat *gm, double X, double Y) {
    /* g's clip, if it has one, lets the screen point (X, Y) show (g drawn with gm): the drawing's test */
    Clip c;
    return !g->has_clip || (clip_init(&c, g, gm) && clip_holds(&c, X, Y));
}

static int group_holds(const Dobj *g, const Mat *gm, double X, double Y) {
    /* a shown object in group g (in a group in it ...) holds the point where g's clip and the clips in it let
       it show: g's part for presses */
    int k;
    if (!clip_lets(g, gm, X, Y))
        return 0;
    for (k = g->kids.n - 1; k >= 0; k--) {
        const Dobj *d = g->kids.items[k];
        Mat m;
        if (!looks_shown(d) || d->kind == K_LIGHT || d->kind == K_OCCLUDER)
            continue;
        m = under(gm, d);
        if (d->kind == K_GROUP ? group_holds(d, &m, X, Y) : holds_point(d, &m, X, Y))
            return 1;
    }
    return 0;
}

static int press_inside(const Dobj *d, double X, double Y) {
    /* e.inside: the point is in d's hit shape (a group: in a shown child's), where the clips of the groups
       around d let it show */
    const Dobj *p;
    Mat m;
    if (d->kind == K_LIGHT || d->kind == K_OCCLUDER)
        return 0;
    for (p = d->parent; p != NULL; p = p->parent)
        if (p->has_clip) {
            m = world(p);
            if (!clip_lets(p, &m, X, Y))
                return 0;
        }
    m = world(d);
    return d->kind == K_GROUP ? group_holds(d, &m, X, Y) : holds_point(d, &m, X, Y);
}

static Dobj *press_in(const List *l, const Mat *pm, double X, double Y, int above, int *held) {
    /* the object of l (from its end) a press at (X, Y) goes to, or NULL. above: a group over l has onTap or
       onTouch, so *held tells it whether a shown object of l holds the point (else an object without
       either is not looked at: thousands of objects under a few buttons cost few hit tests) */
    int k;
    for (k = l->n - 1; k >= 0; k--) {
        Dobj *d = l->items[k];
        int gets = d->has_tap || d->has_touch;
        Mat m;
        if (!looks_shown(d) || d->kind == K_LIGHT || d->kind == K_OCCLUDER)
            continue;                           /* (nor its children) */
        if (d->kind == K_GROUP) {
            int h = 0;
            Dobj *t;
            m = under(pm, d);
            if (!clip_lets(d, &m, X, Y))
                continue;                       /* (the point does not show there: nothing in it is pressed) */
            t = press_in(&d->kids, &m, X, Y, above || gets, &h);
            if (t != NULL)
                return t;
            if (h && gets)
                return d;                       /* (a press on its children that none of them takes) */
            *held |= h;
        } else if (gets || (above && !*held)) {
            m = under(pm, d);
            if (holds_point(d, &m, X, Y)) {
                if (gets)
                    return d;
                *held = 1;                      /* (one without a method does not stop the press) */
            }
        }
    }
    return NULL;
}

static Dobj *press_target(double X, double Y) {
    /* the object a press at (X, Y) goes to: ui, the scenes, bg, the top first */
    int k;
    for (k = nroots() - 1; k >= 0; k--) {
        Stage *s = root_at(k);
        Mat sm;
        Dobj *t;
        int h = 0;
        if (!takes_presses(s))
            continue;
        if (stage_moved(s))
            sm = stage_mat(s);
        if ((t = press_in(&s->kids, stage_moved(s) ? &sm : NULL, X, Y, 0, &h)) != NULL)
            return t;
    }
    return NULL;
}

static int list_pressable(const List *l, int above) {
    /* a shown object of l can get a press: one with onTap or onTouch, or (above: a group over l has one)
       any that is not an empty group */
    int k;
    for (k = 0; k < l->n; k++) {
        const Dobj *d = l->items[k];
        int gets = d->has_tap || d->has_touch;
        if (!looks_shown(d) || d->kind == K_LIGHT || d->kind == K_OCCLUDER)
            continue;
        if (d->kind == K_GROUP ? list_pressable(&d->kids, above || gets) : gets || above)
            return 1;
    }
    return 0;
}

static int pressable(void) {
    /* (px_has_updates) something on the screen can get a press: there is something to call */
    int k;
    if (npressed == 0)
        return 0;
    for (k = 0; k < nroots(); k++)
        if (takes_presses(root_at(k)) && list_pressable(&root_at(k)->kids, 0))
            return 1;
    return 0;
}

static const char *call_press(sf_State *S, Dobj *d, const char *name, long id, int x, int y, int dx, int dy,
                              const char *phase, int inside, size_t *len) {
    /* d's onTap(e) (phase NULL: e = {id, x, y}) or onTouch(e) (e = {id, x, y, dx, dy, phase, inside}), e a
       new dict each time; objects it makes go into d's scene or layer */
    const char *err = NULL;
    cur = scene_of(d);
    if (sf_push(S, sf_getref(S, d->ref)) != SF_OK || sf_pushdict(S) != SF_OK
        || sf_pushnum(S, (double)id) != SF_OK || sf_setkey(S, "id") != SF_OK
        || sf_pushnum(S, x) != SF_OK || sf_setkey(S, "x") != SF_OK
        || sf_pushnum(S, y) != SF_OK || sf_setkey(S, "y") != SF_OK
        || (phase != NULL
            && (sf_pushnum(S, dx) != SF_OK || sf_setkey(S, "dx") != SF_OK || sf_pushnum(S, dy) != SF_OK
                || sf_setkey(S, "dy") != SF_OK || sf_pushstr(S, phase) != SF_OK || sf_setkey(S, "phase") != SF_OK
                || sf_pushbool(S, inside) != SF_OK || sf_setkey(S, "inside") != SF_OK))) {
        *len = 17;
        err = "not enough memory";
    } else if (sf_pcallmethod(S, name, 1) != SF_OK)
        err = keep_error(S, len);
    sf_settop(S, 0);
    cur = active;
    return err;
}

static const char *press_event(sf_State *S, Press *p, const char *phase, int x, int y, size_t *len) {
    /* p's object's onTouch: 'move' (when the point moved) or 'end' at (x, y); 'cancel' instead when the
       object can no longer get presses. After 'end' and 'cancel' the press goes to nobody */
    Dobj *d = p->d;
    int dx = x - p->x, dy = y - p->y;
    if (d == NULL)
        return NULL;
    if (!can_press(d)) {
        p->d = NULL;
        return call_press(S, d, "onTouch", p->id, x, y, 0, 0, "cancel", 0, len);
    }
    if (phase[0] == 'm' && dx == 0 && dy == 0)
        return NULL;
    p->x = x;
    p->y = y;
    if (phase[0] == 'e') {
        p->d = NULL;
        dx = dy = 0;                            /* (a release that moved: its 'move' came first) */
    }
    return call_press(S, d, "onTouch", p->id, x, y, dx, dy, phase, press_inside(d, x, y), len);
}

static const char *press_down(sf_State *S, Press *p, long id, int x, int y, size_t *len) {
    /* a press begins: the object on top there gets onTouch('begin') (and keeps the press), then onTap
       (when it can still get presses) */
    Dobj *d;
    const char *err = NULL;
    p->on = 1;
    p->id = id;
    p->d = NULL;
    p->x = x;
    p->y = y;
    if (npressed == 0 || (d = press_target(x, y)) == NULL)
        return NULL;
    if (d->has_touch) {
        p->d = d;                               /* (before the call: it may remove d, or lift the press) */
        err = call_press(S, d, "onTouch", id, x, y, 0, 0, "begin", 1, len);
        if (err != NULL || !can_press(d))
            return err;
    }
    if (d->has_tap)
        err = call_press(S, d, "onTap", id, x, y, 0, 0, NULL, 0, len);
    return err;
}

static const char *press_up(sf_State *S, Press *p, int x, int y, size_t *len) {
    /* a release: the last 'move' when it moved, then 'end' */
    const char *err = press_event(S, p, "move", x, y, len);
    if (err == NULL)
        err = press_event(S, p, "end", x, y, len);
    p->on = 0;
    p->d = NULL;
    return err;
}

static const char *mouse_presses(sf_State *S, size_t *len) {
    /* the mouse's left button (id 0): its presses and releases since the last frame in order, then where
       it is now */
    const PxInput *in = &px.in;
    Press *p = &presses[0];
    const char *err = NULL;
    int k;
    for (k = 0; k < in->nclick && err == NULL; k++) {
        const PxClick *c = &in->click[k];
        if (c->down && !p->on)
            err = press_down(S, p, 0, c->x, c->y, len);
        else if (!c->down && p->on)
            err = press_up(S, p, c->x, c->y, len);
    }
    if (err == NULL && in->rdown && !p->on)    /* (more than PX_CLICKS: how it is now) */
        err = press_down(S, p, 0, in->rx, in->ry, len);
    else if (err == NULL && !in->rdown && p->on)
        err = press_up(S, p, in->rx, in->ry, len);
    if (err == NULL && p->on)
        err = press_event(S, p, "move", in->rx, in->ry, len);
    return err;
}

static const char *finger_presses(sf_State *S, size_t *len) {
    /* each finger in the order of their ids, as pixel.touches() has them this frame */
    const PxInput *in = &px.in;
    const char *err = NULL;
    int k, j;
    for (j = 1; j < NPRESSES; j++) {            /* (a finger no longer there: let go, without a call) */
        int there = 0;
        for (k = 0; k < in->ntouch && !there; k++)
            there = in->touch[k].id == presses[j].id;
        if (presses[j].on && !there)
            presses[j].on = 0, presses[j].d = NULL;
    }
    for (k = 0; k < in->ntouch && err == NULL; k++) {
        const PxTouch *t = &in->touch[k];
        Press *p = NULL;
        for (j = 1; j < NPRESSES && p == NULL; j++)
            if (presses[j].on && presses[j].id == t->id)
                p = &presses[j];
        if (p == NULL) {
            if (t->phase != PX_BEGIN)
                continue;                       /* (lifted: its press is over) */
            for (j = 1; j < NPRESSES && p == NULL; j++)
                if (!presses[j].on)
                    p = &presses[j];
            if (p != NULL)
                err = press_down(S, p, t->id, t->x, t->y, len);
        } else if (t->phase == PX_END)
            err = press_up(S, p, t->x, t->y, len);
        else
            err = press_event(S, p, "move", t->x, t->y, len);
    }
    return err;
}

const char *px_pointer_events(sf_State *S, size_t *len) {
    /* this frame's presses (규격.md 4.2): the mouse's left button, then each finger. References let go during
       it wait for its end */
    const char *err;
    state = S;
    in_phase = 1;
    err = mouse_presses(S, len);
    if (err == NULL)
        err = finger_presses(S, len);
    after_phase(S);
    return err;
}

/* ---------------------------------------------------------------- tags

   setTag(name) / getTag(): a name for the program's own use (hits, onHit), and what a body's ignore looks
   at. Each name met gets a number for the run; the first 63 names that bodies use (a body's tag, a name in
   an ignore list) get the bodies' collision bits for the run (bit 0: no tag) */

#define MAXBODYTAGS 63
static char **tagname;
static size_t *taglen;
static int *tagbits;                    /* the name's collision bit, 1 ... 63; 0: none (yet) */
static int ntags, captags, nbits;

static int tag_of(sf_Call *c, const char *s, size_t n) {
    /* the name's number, a new one when it is new */
    int k;
    char *copy;
    for (k = 0; k < ntags; k++)
        if (taglen[k] == n && memcmp(tagname[k], s, n) == 0)
            return k;
    if (ntags == captags) {
        int cap = captags ? captags * 2 : 16;
        char **nn = (char **)realloc(tagname, (size_t)cap * sizeof(char *));
        size_t *nl;
        int *nb;
        if (nn == NULL)
            sf_error(c, "not enough memory");
        tagname = nn;
        nl = (size_t *)realloc(taglen, (size_t)cap * sizeof(size_t));
        if (nl == NULL)
            sf_error(c, "not enough memory");
        taglen = nl;
        nb = (int *)realloc(tagbits, (size_t)cap * sizeof(int));
        if (nb == NULL)
            sf_error(c, "not enough memory");
        tagbits = nb;
        captags = cap;
    }
    copy = (char *)malloc(n + 1);
    if (copy == NULL)
        sf_error(c, "not enough memory");
    memcpy(copy, s, n);
    copy[n] = 0;
    tagname[ntags] = copy;
    taglen[ntags] = n;
    tagbits[ntags] = 0;
    return ntags++;
}

static uint64_t tag_bit(int tag) {
    /* tag: 0 none, else the number + 1. 0: a name with no bit yet */
    return tag == 0 ? 1 : tagbits[tag - 1] > 0 ? (uint64_t)1 << tagbits[tag - 1] : 0;
}

static int tag_take(int tag) {
    /* a bit for a name that a body uses, when it has none; 0: the 63 are taken */
    if (tag_bit(tag) != 0)
        return 1;
    if (nbits == MAXBODYTAGS)
        return 0;
    tagbits[tag - 1] = ++nbits;
    return 1;
}

static int named_in(sf_Value list, size_t n, const char *s, size_t len) {
    /* s among the first n strs of the list */
    size_t k;
    for (k = 0; k < n; k++) {
        size_t m;
        const char *t = sf_tostring(sf_listget(list, k), &m);
        if (m == len && memcmp(t, s, len) == 0)
            return 1;
    }
    return 0;
}

static void body_filter(Body *bd);

static void m_setTag(sf_Call *c) {
    Dobj *d = me(c);
    sf_Value v = sf_arg(c, 0);
    int tag = 0;
    if (sf_type(v) != SF_TYPE_NIL) {
        if (sf_type(v) != SF_TYPE_STR) {
            char got[48];
            got_text(v, got, sizeof got);
            sf_error(c, "argument 1 of %s.setTag must be a str or nil (got %s)", name_of(d), got);
        }
        tag = tag_of(c, sf_str(c, 0), sf_strlen(c, 0)) + 1;
        if (d->body != NULL && !tag_take(tag))
            sf_error(c, "%s.setTag: bodies tell %d tags apart, and this is a new one past them", name_of(d),
                     MAXBODYTAGS);
    }
    d->tag = tag;
    if (d->body != NULL)
        body_filter(d->body);
    ret_self(c);
}

static void m_getTag(sf_Call *c) {
    Dobj *d = me(c);
    if (d->tag == 0)
        sf_retnil(c);
    else
        sf_retlstr(c, tagname[d->tag - 1], taglen[d->tag - 1]);
}

/* ---------------------------------------------------------------- bodies (규격.md 5.5)

   obj.setBody(kind [, opts]) gives an object a body of Box2D (px_body.c): 'dynamic' (moved by the physics),
   'static' (stays), 'kinematic' (moves as the program moves it, and pushes the dynamic ones). Its shape is
   the hit shape with the object's own scale (not its parents'), in the coordinates of the list it is in:
   the bodies of one list (a scene's, a layer's or a group's children) are one world and touch each other;
   other lists are other worlds. The parents do not move the world (a camera group), a wave does not move
   the body.

   The movement step: the objects without bodies move as before, and those with one (their x, y and rot are
   the physics' for a dynamic body; a kinematic one moves as any object, by its changes a second and its
   shift); then each world shown makes this frame's steps of 1/240 s, floor(f 240 / FPS) - floor((f - 1)
   240 / FPS) on its own f-th frame (a hidden scene's world waits, and does not catch up), and the
   dynamic bodies' places and velocities go back into the objects (getX, getDx). What the program changed
   since (setX, setDx, setScale, setHitBox ...) goes to the body before the next steps: setX of a dynamic or
   static body moves it there at once (its velocity stays); a kinematic body's move in a frame is the
   velocity that takes it there in the frame's steps (so what stands on it goes with it), and it ends
   exactly there.

   What touched: in each step, the pairs of bodies that began or ended touching (a sensor: overlapping),
   only the change of the step (a shape changed in place ends and begins in the same step: nothing). Their
   onHit(me, other, nx, ny) and onLeave(me, other) are called right after the movement step, before
   pixel.run's function (the events phase): world by world in the order the worlds were made, step by step,
   in a step its leaves, then its hits, pair by pair in the order the objects were made, the object made
   first first. (nx, ny): the unit normal from the other to me (0, 0 with a sensor). A pair is skipped when one of
   the two was removed, lost its body, or went into another list (Group.add, setLayer) before its turn; the
   second's call is made when only the first is gone by its own call. Removing an object, changing its body,
   or moving it into another list ends its touching without onLeave. */

struct World {
    PxbWorld *b;
    const List *list;                   /* the list whose bodies it has */
    Stage *stage;                       /* that list's owner: a scene or layer, or a group */
    Dobj *group;
    long frames;                        /* the frames it made steps on */
    Body **bodies;                      /* this world's bodies, in insertion order */
    int nbodies, capbodies;
    int leaving;                        /* (worlds_room) */
    int shown_now;                      /* cached world_shown() for bodies_frame */
};


static World **worlds;                  /* in the order they were made */
static int nworlds, capworlds;
static Body **bodies;                   /* in the order they were made */
static int nbodies, capbodies;
static uint64_t body_ids;
static double grav_x, grav_y;           /* pixel.setGravity: points / s^2 */
static int b2_ready;

typedef struct Pair {                   /* two bodies that touch: a made before b */
    Body *a, *b;
} Pair;
static Pair *pairs;                     /* sorted by (a->id, b->id) */
static int npairs, cappairs;

typedef struct Ev {                     /* an onHit or onLeave pair for the events phase */
    Body *a, *b;
    unsigned pa, pb;                    /* their places then (Body.place) */
    int hit;
    double nx, ny;                      /* from a to b */
} Ev;
static Ev *evs;
static int nevs, capevs;
static int delivering;
static Body *dead;                      /* bodies dropped during the events phase: freed after it */

typedef struct Touch {                  /* a pair's change in one step */
    Body *a, *b;
    int before, after;
    double nx, ny;
} Touch;
static Touch *touches;
static int ntouches, captouches;

static int grow(void **p, int *cap, int need, size_t size) {
    if (need > *cap) {
        int nc = *cap ? *cap : 16;
        void *q;
        while (nc < need)
            nc *= 2;
        q = realloc(*p, (size_t)nc * size);
        if (q == NULL)
            return 0;
        *p = q;
        *cap = nc;
    }
    return 1;
}

static void cos_sin_of(double deg, double *c, double *s) {
    sincos_deg(deg, s, c);
}

static void body_shape(const Dobj *d, PxbShape *sh) {
    /* the hit shape with the object's own scale, in the body's coordinates */
    Local s;
    double sx = d->sx, sy = d->sy;
    int k;
    hit_local(d, &s);
    memset(sh, 0, sizeof *sh);
    if (!(isfinite(sx) && isfinite(sy)))
        return;
    if (s.poly != NULL) {
        /* (a flipped scale turns the corners the other way round: Box2D's hull is made of the points, in any order) */
        sh->type = PXB_POLY;
        sh->n = s.poly->n;
        for (k = 0; k < sh->n; k++) {
            sh->x[k] = sx * (s.cx + s.poly->x[k]) + 0.0;
            sh->y[k] = sy * (s.cy + s.poly->y[k]) + 0.0;
        }
    } else if (s.circle) {
        if (fabs(sx) == fabs(sy)) {
            sh->type = PXB_CIRCLE;
            sh->cx = sx * s.cx;
            sh->cy = sy * s.cy;
            sh->r = s.r * fabs(sx);
        } else {
            sh->type = PXB_POLY;
            sh->n = 8;
            for (k = 0; k < 8; k++) {
                sh->x[k] = sx * (s.cx + s.r * OCT[k][0]);
                sh->y[k] = sy * (s.cy + s.r * OCT[k][1]);
            }
        }
    } else {
        sh->type = PXB_BOX;
        sh->cx = sx * s.cx;
        sh->cy = sy * s.cy;
        sh->hw = fabs(sx) * s.w / 2;
        sh->hh = fabs(sy) * s.h / 2;
    }
}

static int finite_place(const Dobj *d) {
    return isfinite(d->rot) && isfinite(d->sx) && isfinite(d->sy) && fabs(d->x) < PXB_FAR && fabs(d->y) < PXB_FAR;
}

static World *world_for(Dobj *d) {
    /* the world of the list d is in, made when there is none (NULL: no more worlds, or no memory) */
    const List *l = home(d);
    World *w;
    int k;
    for (k = 0; k < nworlds; k++)
        if (worlds[k]->list == l)
            return worlds[k];
    if (!grow((void **)&worlds, &capworlds, nworlds + 1, sizeof(World *)))
        return NULL;
    w = (World *)calloc(1, sizeof(World));
    if (w == NULL)
        return NULL;
    if (!b2_ready) {
        pxb_init();
        b2_ready = 1;
    }
    w->b = pxb_world_new(grav_x, grav_y);
    if (w->b == NULL) {
        free(w);
        return NULL;
    }
    w->list = l;
    w->group = d->parent;
    w->stage = d->parent == NULL ? d->stage : NULL;
    worlds[nworlds++] = w;
    return w;
}

static void world_leave(World *w, const Body *bd) {
    /* a body less; an empty world goes */
    int k;
    if (w == NULL)
        return;
    if (bd != NULL) {
        for (k = 0; k < w->nbodies; k++)
            if (w->bodies[k] == bd) {
                memmove(w->bodies + k, w->bodies + k + 1, (size_t)(w->nbodies - k - 1) * sizeof(Body *));
                w->nbodies--;
                break;
            }
    }
    if (w->nbodies > 0)
        return;
    pxb_world_free(w->b);
    for (k = 0; k < nworlds; k++)
        if (worlds[k] == w) {
            memmove(worlds + k, worlds + k + 1, (size_t)(nworlds - k - 1) * sizeof(World *));
            nworlds--;
            break;
        }
    free(w->bodies);
    free(w);
}

static int world_shown(const World *w) {
    return (w->group != NULL ? scene_of(w->group) : w->stage)->shown;
}

static uint64_t body_category(const Body *bd) {
    return tag_bit(bd->d->tag);
}

static void body_filter(Body *bd) {
    if (bd->b != NULL)
        pxb_set_filter(bd->b, body_category(bd), ~bd->ignore);
}

static void pxdef_of(const Body *bd, PxbDef *def) {
    Dobj *d = bd->d;
    memset(def, 0, sizeof *def);
    def->type = bd->kind;
    def->x = d->x;
    def->y = d->y;
    cos_sin_of(d->rot, &def->c, &def->s);
    def->vx = d->dx;
    def->vy = d->dy;
    def->w = d->drot * (3.14159265358979323846 / 180);
    def->friction = bd->friction;
    def->bounce = bd->bounce;
    def->damping = bd->damping;
    def->gravity_scale = bd->gscale;
    def->fixed_rotation = bd->kind == PXB_DYNAMIC && !bd->rotate;
    def->sensor = bd->sensor;
    def->one_way = bd->oneway;
    def->events = bd->listens;
    def->category = body_category(bd);
    def->mask = ~bd->ignore;
    def->user = (void *)bd;
}

static void pairs_drop(const Body *bd) {
    /* its touching ends, without onLeave */
    int k, n = 0;
    for (k = 0; k < npairs; k++)
        if (pairs[k].a != bd && pairs[k].b != bd)
            pairs[n++] = pairs[k];
    npairs = n;
}

static int body_place(Body *bd) {
    /* bd's Box2D body in the world of the list its object is in now; 0: no world */
    PxbDef def;
    World *w = world_for(bd->d);
    if (w == NULL)
        return 0;
    if (!grow((void **)&w->bodies, &w->capbodies, w->nbodies + 1, sizeof(Body *))) {
        world_leave(w, NULL);
        return 0;
    }
    pxdef_of(bd, &def);
    body_shape(bd->d, &bd->lshape);
    bd->b = pxb_body_new(w->b, &def, &bd->lshape);
    if (bd->b == NULL) {
        world_leave(w, NULL);
        return 0;
    }
    {
        /* keep bodies in creation order (bd->id), matching the global bodies[] order even after Group.add */
        int pos = w->nbodies;
        while (pos > 0 && w->bodies[pos - 1]->id > bd->id)
            pos--;
        if (pos < w->nbodies)
            memmove(w->bodies + pos + 1, w->bodies + pos, (size_t)(w->nbodies - pos) * sizeof(Body *));
        w->bodies[pos] = bd;
        w->nbodies++;
    }
    bd->w = w;
    bd->off = !finite_place(bd->d);
    if (bd->off)
        pxb_enable(bd->b, 0);
    bd->lx = bd->d->x;
    bd->ly = bd->d->y;
    bd->lrot = bd->d->rot;
    bd->ldx = bd->d->dx;
    bd->ldy = bd->d->dy;
    bd->ldrot = bd->d->drot;
    bd->lsx = bd->d->sx;
    bd->lsy = bd->d->sy;
    bd->lax = bd->d->ax;
    bd->lay = bd->d->ay;
    bd->lshape_gen = bd->d->shape_gen;
    if (bd->kind == PXB_DYNAMIC && bd->rotate)
        pxb_rot(bd->b, &bd->c0, &bd->s0);
    return 1;
}

static void body_unplace(Body *bd) {
    bd->place++;                                /* (the events made before name it no more) */
    if (bd->b != NULL) {
        pxb_body_free(bd->b);
        bd->b = NULL;
        world_leave(bd->w, bd);
        bd->w = NULL;
    }
    pairs_drop(bd);
}

static int worlds_room(sf_Call *c, Dobj *one, const List *to) {
    /* few enough worlds after one (or else every argument of c) went into the list to */
    int k, j, n = one != NULL ? 1 : sf_nargs(c), need = 0, has = 0, freed = 0;
    for (k = 0; k < nworlds; k++) {
        worlds[k]->leaving = 0;
        has |= worlds[k]->list == to;
    }
    for (k = 0; k < n; k++) {
        Dobj *d = one != NULL ? one : (Dobj *)sf_objdata(sf_arg(c, k));
        int again = 0;
        if (d->body == NULL || home(d) == to)
            continue;
        for (j = 0; j < k; j++)
            again |= (Dobj *)sf_objdata(sf_arg(c, j)) == d;
        if (again)
            continue;
        need = 1;
        if (d->body->b != NULL)
            d->body->w->leaving++;
    }
    for (k = 0; k < nworlds; k++)
        freed += worlds[k]->leaving > 0 && worlds[k]->leaving == worlds[k]->nbodies;
    return nworlds - freed + (need && !has) <= PXB_MAX_WORLDS;
}

static void body_move_out(Dobj *d, const List *to) {
    /* (Group.add, setLayer) d goes into the list to: its body leaves its world, its touching ends without
       onLeave */
    if (d->body != NULL && home(d) != to)
        body_unplace(d->body);
}

static void body_move_in(Dobj *d) {
    /* and comes into the world of the list d is in now (no world: body_sync tries again) */
    if (d->body != NULL && d->body->b == NULL)
        body_place(d->body);
}

static void body_drop(Body *bd) {
    /* removed, removeBody, setBody again: the body goes; its functions are let go */
    Dobj *d = bd->d;
    int k;
    bd->alive = 0;
    body_unplace(bd);
    if (bd->hitref > 0)
        let_go(bd->hitref);
    if (bd->leaveref > 0)
        let_go(bd->leaveref);
    bd->hitref = bd->leaveref = 0;
    d->body = NULL;
    for (k = 0; k < nbodies; k++)
        if (bodies[k] == bd) {
            memmove(bodies + k, bodies + k + 1, (size_t)(nbodies - k - 1) * sizeof(Body *));
            nbodies--;
            break;
        }
    if (delivering) {
        bd->next_dead = dead;                   /* (the events still name it) */
        dead = bd;
    } else
        free(bd);
}

#define BODYKEYS "bounce, friction, damping, rotate, sensor, oneWay, ignore, gravityScale, onHit, onLeave"
enum { BK_BOUNCE = 1, BK_FRICTION = 2, BK_DAMPING = 4, BK_ROTATE = 8, BK_SENSOR = 16, BK_ONEWAY = 32,
       BK_IGNORE = 64, BK_GSCALE = 128, BK_ONHIT = 256, BK_ONLEAVE = 512 };

static int moves_place(const Dobj *d) {
    /* its shift changes x, y or rot */
    size_t k;
    if (d->shift == NULL || d->shift->done)
        return 0;
    for (k = 0; k < d->shift->nsteps; k++)
        if (d->shift->steps[k].has & (1u << F_X | 1u << F_Y | 1u << F_ROT))
            return 1;
    return 0;
}

static void m_setBody(sf_Call *c) {
    /* obj.setBody(kind [, opts]): everything checked first; a removed object's: checked, nothing made */
    Dobj *d = me(c);
    const char *kind = name_of(d), *ks = sf_str(c, 0), *key;
    size_t kn = sf_strlen(c, 0), i = 0, klen;
    sf_State *S = sf_state(c);
    sf_Value opts = sf_arg(c, 1), val, fhit = sf_nilvalue(), fleave = sf_nilvalue();
    sf_Value ignval = sf_nilvalue();
    char pre[64], got[48];
    int k, bk = -1, given = 0, rotate = 0, sensor = 0, oneway = 0, newbits = 0, nbits0;
    double bounce = 0, friction = 0.3, damping = 0, gscale = 1, dx0, dy0, drot0;
    unsigned moving0;
    uint64_t ignore = 0;
    size_t nign = 0, j;
    Body *bd;
    for (k = 0; k < 3; k++)
        if (strlen(KINDNAME[k]) == kn && memcmp(KINDNAME[k], ks, kn) == 0)
            bk = k;
    if (bk < 0) {
        got_text(sf_arg(c, 0), got, sizeof got);
        sf_error(c, "argument 1 of %s.setBody must be 'dynamic', 'static' or 'kinematic' (got %s)", kind, got);
    }
    snprintf(pre, sizeof pre, "argument 2 of %s.setBody", kind);
    while (sf_type(opts) == SF_TYPE_DICT && sf_nextkey(opts, &i, &key, &klen, &val)) {
        int t = sf_type(val), bit;
        got_text(val, got, sizeof got);
        bit = key_is(key, klen, "bounce") ? BK_BOUNCE : key_is(key, klen, "friction") ? BK_FRICTION
            : key_is(key, klen, "damping") ? BK_DAMPING : key_is(key, klen, "rotate") ? BK_ROTATE
            : key_is(key, klen, "sensor") ? BK_SENSOR : key_is(key, klen, "oneWay") ? BK_ONEWAY
            : key_is(key, klen, "ignore") ? BK_IGNORE : key_is(key, klen, "gravityScale") ? BK_GSCALE
            : key_is(key, klen, "onHit") ? BK_ONHIT : key_is(key, klen, "onLeave") ? BK_ONLEAVE : 0;
        if (bit == 0)
            sf_error(c, "%s has an unknown key '%.*s' (the keys are " BODYKEYS ")", pre, klen > 24 ? 24 : (int)klen,
                     key);
        given |= bit;
        if (bit & (BK_BOUNCE | BK_FRICTION | BK_DAMPING | BK_GSCALE)) {
            double x;
            if (t != SF_TYPE_NUM)
                sf_error(c, "%s: %.*s must be a num (got %s)", pre, (int)klen, key, got);
            x = sf_tonumber(val);
            if (bit == BK_GSCALE ? !(x > -HUGE_VAL && x < HUGE_VAL) : !(x >= 0 && x < HUGE_VAL))
                sf_error(c, "%s: %.*s must be %s (got %s)", pre, (int)klen, key,
                         bit == BK_GSCALE ? "a finite number" : "0 or more and less than math.HUGE", got);
            if (bit == BK_BOUNCE)
                bounce = x;
            else if (bit == BK_FRICTION)
                friction = x;
            else if (bit == BK_DAMPING)
                damping = x;
            else
                gscale = x;
        } else if (bit & (BK_ROTATE | BK_SENSOR | BK_ONEWAY)) {
            if (t != SF_TYPE_BOOL)
                sf_error(c, "%s: %.*s must be true or false (got %s)", pre, (int)klen, key, got);
            if (bit == BK_ROTATE)
                rotate = sf_istrue(val);
            else if (bit == BK_SENSOR)
                sensor = sf_istrue(val);
            else
                oneway = sf_istrue(val);
        } else if (bit == BK_IGNORE) {
            size_t n = sf_listlen(val);
            if (t != SF_TYPE_LIST)
                sf_error(c, "%s: ignore must be a list of tags (got %s)", pre, got);
            ignval = val;
            nign = n;
            newbits = 0;
            for (j = 0; j < n; j++) {
                sf_Value e = sf_listget(val, j);
                size_t en;
                const char *es = sf_tostring(e, &en);
                int tag;
                if (sf_type(e) != SF_TYPE_STR) {
                    got_text(e, got, sizeof got);
                    sf_error(c, "%s: ignore[%lu] must be a str (got %s)", pre, (unsigned long)j, got);
                }
                tag = tag_of(c, es, en) + 1;
                if (tag_bit(tag) == 0 && !named_in(val, j, es, en) && nbits + ++newbits > MAXBODYTAGS)
                    sf_error(c, "%s: ignore[%lu]: bodies tell %d tags apart, and '%.*s' is past them", pre,
                             (unsigned long)j, MAXBODYTAGS, en > 24 ? 24 : (int)en, es);
            }
        } else {
            if (t != SF_TYPE_FUNC)
                sf_error(c, "%s: %.*s must be a func (got %s)", pre, (int)klen, key, got);
            if (bit == BK_ONHIT)
                fhit = val;
            else
                fleave = val;
        }
    }
    if (bk != PXB_DYNAMIC && (given & (BK_ROTATE | BK_DAMPING | BK_GSCALE)))
        sf_error(c, "%s: %s is for a 'dynamic' body", pre,
                 given & BK_ROTATE ? "rotate" : given & BK_DAMPING ? "damping" : "gravityScale");
    if (bk == PXB_DYNAMIC && (given & BK_ONEWAY))
        sf_error(c, "%s: oneWay is for a 'static' or 'kinematic' body (a platform)", pre);
    if (d->ref <= 0) {
        ret_self(c);
        return;
    }
    if (!(isfinite(d->x) && isfinite(d->y) && isfinite(d->rot) && isfinite(d->sx) && isfinite(d->sy)))
        sf_error(c, "%s.setBody on an object whose x, y, rot or scale is nan or math.HUGE", kind);
    if (bk != PXB_KINEMATIC && moves_place(d))
        sf_error(c, "%s.setBody('%s') while its shift changes x, y or rot; stopShift first (or a 'kinematic' body)",
                 kind, KINDNAME[bk]);
    if (tag_bit(d->tag) == 0 && !named_in(ignval, nign, tagname[d->tag - 1], taglen[d->tag - 1])
        && nbits + newbits + 1 > MAXBODYTAGS)
        sf_error(c, "%s.setBody: bodies tell %d tags apart, and its tag is past them", kind, MAXBODYTAGS);
    if (!room_for(2) || !grow((void **)&bodies, &capbodies, nbodies + 1, sizeof(Body *)))
        sf_error(c, "not enough memory");
    bd = (Body *)calloc(1, sizeof(Body));
    if (bd == NULL)
        sf_error(c, "not enough memory");
    state = S;
    nbits0 = nbits;                             /* (the bits now: they cannot run out, counted above) */
    tag_take(d->tag);
    for (j = 0; j < nign; j++) {
        size_t en;
        const char *es = sf_tostring(sf_listget(ignval, j), &en);
        int tag = tag_of(c, es, en) + 1;        /* (a name met above: no new one) */
        tag_take(tag);
        ignore |= tag_bit(tag);
    }
    bd->d = d;
    bd->ref = d->ref;
    bd->kind = bk;
    bd->alive = 1;
    bd->id = ++body_ids;
    bd->bounce = bounce;
    bd->friction = friction;
    bd->damping = damping;
    bd->gscale = gscale;
    bd->rotate = rotate;
    bd->sensor = sensor;
    bd->oneway = oneway;
    bd->ignore = ignore;
    bd->listens = sf_type(fhit) == SF_TYPE_FUNC || sf_type(fleave) == SF_TYPE_FUNC;
    dx0 = d->dx;
    dy0 = d->dy;
    drot0 = d->drot;
    moving0 = d->moving;
    if (bk == PXB_STATIC) {                     /* (a static body does not move; a dynamic one turns only so) */
        d->dx = d->dy = d->drot = 0;
        d->moving &= ~7u;
    } else if (bk == PXB_DYNAMIC && !rotate) {
        d->drot = 0;
        d->moving &= ~4u;
    }
    if (!body_place(bd)) {                      /* (beside the old body: in the same world) */
        d->dx = dx0;
        d->dy = dy0;
        d->drot = drot0;
        d->moving = moving0;
        for (k = 0; k < ntags; k++)
            if (tagbits[k] > nbits0)
                tagbits[k] = 0;
        nbits = nbits0;
        free(bd);
        sf_error(c, "%s.setBody: no more physics worlds (bodies in at most %d lists at once)", kind, PXB_MAX_WORLDS);
    }
    if (d->body != NULL)
        body_drop(d->body);
    d->body = bd;
    bodies[nbodies++] = bd;
    if (sf_type(fhit) == SF_TYPE_FUNC) {        /* (room_for: these two cannot fail for room) */
        if ((bd->hitref = sf_ref(S, fhit)) == 0)
            sf_error(c, "not enough memory");
        nheld++;
    }
    if (sf_type(fleave) == SF_TYPE_FUNC) {
        if ((bd->leaveref = sf_ref(S, fleave)) == 0)
            sf_error(c, "not enough memory");
        nheld++;
    }
    ret_self(c);
}

static void m_removeBody(sf_Call *c) {
    Dobj *d = me(c);
    state = sf_state(c);
    if (d->body != NULL)
        body_drop(d->body);
    ret_self(c);
}

static void m_getBody(sf_Call *c) {
    Dobj *d = me(c);
    if (d->body == NULL)
        sf_retnil(c);
    else
        sf_retstr(c, KINDNAME[d->body->kind]);
}

static void m_isOnGround(sf_Call *c) {
    /* (a dynamic body) resting on something: a touching contact (not a sensor) pushing it within 45 degrees
       of up, against its gravity (none: false) */
    Body *bd = me(c)->body;
    double gx, gy, n;
    int on;
    if (bd == NULL || bd->b == NULL || bd->off || bd->kind != PXB_DYNAMIC) {
        sf_retbool(c, 0);
        return;
    }
    gx = grav_x * bd->gscale;
    gy = grav_y * bd->gscale;
    n = sqrt(gx * gx + gy * gy);
    on = n > 0 && isfinite(n) ? pxb_on_ground(bd->b, -gx / n, -gy / n) : 0;
    if (on < 0)
        sf_error(c, "not enough memory");
    sf_retbool(c, on);
}

void px_set_gravity(sf_Call *c) {
    double gx = sf_num(c, 0), gy = sf_num(c, 1);
    int k;
    if (!(gx > -HUGE_VAL && gx < HUGE_VAL))
        sf_argerror(c, 0, "must not be nan or math.HUGE");
    if (!(gy > -HUGE_VAL && gy < HUGE_VAL))
        sf_argerror(c, 1, "must not be nan or math.HUGE");
    grav_x = gx;
    grav_y = gy;
    for (k = 0; k < nworlds; k++)
        pxb_world_gravity(worlds[k]->b, gx, gy);
    for (k = 0; k < nbodies; k++)               /* (sleeping bodies feel the new gravity) */
        if (bodies[k]->b != NULL)
            pxb_wake(bodies[k]->b);
}

void px_get_gravity_x(sf_Call *c) { sf_retnum(c, grav_x); }
void px_get_gravity_y(sf_Call *c) { sf_retnum(c, grav_y); }

/* ---------------------------------------------------------------- the physics' part of the movement step */

static int body_oom;                    /* a change of touching was lost for want of memory: an error */

static void on_event(void *ctx, int what, void *ua, void *ub, double nx, double ny) {
    /* a begin or end of a step: kept as the pair's change in the step */
    Body *a = (Body *)ua, *b = (Body *)ub;
    int k;
    (void)ctx;
    if (!a->alive || !b->alive || !(a->listens || b->listens))
        return;                                 /* (a pair nobody listens to: no event, so no need of its pairs
                                                   entry; Box2D reports it only for a sensor) */
    if (a->kind != PXB_DYNAMIC && b->kind != PXB_DYNAMIC && !(a->sensor && b->kind == PXB_KINEMATIC) &&
        !(b->sensor && a->kind == PXB_KINEMATIC))
        return;                                 /* (a pair with a dynamic body, or a sensor and a kinematic body;
                                                   the engine's sensors see static bodies too) */
    if (b->d->serial < a->d->serial) {
        Body *t = a;
        a = b;
        b = t;
        nx = 0.0 - nx;                          /* (not -0) */
        ny = 0.0 - ny;
    }
    for (k = 0; k < ntouches; k++)
        if (touches[k].a == a && touches[k].b == b)
            break;
    if (k == ntouches) {
        int lo = 0, hi = npairs, found = 0;
        if (!grow((void **)&touches, &captouches, ntouches + 1, sizeof(Touch))) {
            body_oom = 1;
            return;
        }
        while (lo < hi) {
            int mid = (lo + hi) / 2;
            const Pair *p = &pairs[mid];
            if (p->a->id < a->id || (p->a->id == a->id && p->b->id < b->id))
                lo = mid + 1;
            else
                hi = mid;
        }
        found = lo < npairs && pairs[lo].a == a && pairs[lo].b == b;
        touches[k].a = a;
        touches[k].b = b;
        touches[k].before = touches[k].after = found;
        touches[k].nx = touches[k].ny = 0;
        ntouches++;
    }
    touches[k].after = what == PXB_BEGIN;
    if (what == PXB_BEGIN) {
        touches[k].nx = nx;
        touches[k].ny = ny;
    }
}

static int touch_order(const void *p, const void *q) {
    /* a step's leaves before its hits, each in the order the objects were made (a pair's a, then b) */
    const Touch *x = (const Touch *)p, *y = (const Touch *)q;
    if (x->after != y->after)
        return x->after - y->after;
    if (x->a->d->serial != y->a->d->serial)
        return x->a->d->serial < y->a->d->serial ? -1 : 1;
    return x->b->d->serial < y->b->d->serial ? -1 : x->b->d->serial > y->b->d->serial;
}

static void step_done(void) {
    /* the changes of a step: into the pairs and the events, in their order */
    int k;
    qsort(touches, (size_t)ntouches, sizeof(Touch), touch_order);
    for (k = 0; k < ntouches; k++) {
        Touch *t = &touches[k];
        int lo = 0, hi = npairs;
        if (t->before == t->after)
            continue;
        while (lo < hi) {
            int mid = (lo + hi) / 2;
            const Pair *p = &pairs[mid];
            if (p->a->id < t->a->id || (p->a->id == t->a->id && p->b->id < t->b->id))
                lo = mid + 1;
            else
                hi = mid;
        }
        if (t->after) {
            if (!grow((void **)&pairs, &cappairs, npairs + 1, sizeof(Pair))) {
                body_oom = 1;
                continue;
            }
            memmove(pairs + lo + 1, pairs + lo, (size_t)(npairs - lo) * sizeof(Pair));
            pairs[lo].a = t->a;
            pairs[lo].b = t->b;
            npairs++;
        } else if (lo < npairs && pairs[lo].a == t->a && pairs[lo].b == t->b) {
            memmove(pairs + lo, pairs + lo + 1, (size_t)(npairs - lo - 1) * sizeof(Pair));
            npairs--;
        }
        if (t->after ? t->a->hitref || t->b->hitref : t->a->leaveref || t->b->leaveref) {
            Ev *e;
            if (!grow((void **)&evs, &capevs, nevs + 1, sizeof(Ev))) {
                body_oom = 1;
                continue;
            }
            e = &evs[nevs++];
            e->a = t->a;
            e->b = t->b;
            e->pa = t->a->place;
            e->pb = t->b->place;
            e->hit = t->after;
            e->nx = t->nx;
            e->ny = t->ny;
        }
    }
    ntouches = 0;
}

static int shape_same(const PxbShape *p, const PxbShape *q) {
    return memcmp(p, q, sizeof *p) == 0;
}

static void body_sync(Body *bd) {
    /* what the program changed since the body's last step: to the body */
    Dobj *d = bd->d;
    double c, s;
    if (bd->b == NULL || bd->w->list != home(d)) {
        body_unplace(bd);                       /* (into another list: Group.add, setLayer) */
        if (!body_place(bd))
            return;
    }
    if (!finite_place(d)) {
        if (!bd->off)
            pxb_enable(bd->b, 0);
        bd->off = 1;
        return;
    }
    if (bd->off) {                              /* (where the object is now; a kinematic body without a move) */
        bd->off = 0;
        pxb_enable(bd->b, 1);
        cos_sin_of(d->rot, &c, &s);
        pxb_set_pose(bd->b, d->x, d->y, c, s);
        if (bd->kind == PXB_DYNAMIC && bd->rotate)
            pxb_rot(bd->b, &bd->c0, &bd->s0);
        bd->lx = d->x;
        bd->ly = d->y;
        bd->lrot = d->rot;
        bd->ldx = nan("");                      /* (a dynamic body's velocity again, below) */
    }
    if (d->sx != bd->lsx || d->sy != bd->lsy || d->ax != bd->lax || d->ay != bd->lay
        || d->shape_gen != bd->lshape_gen) {
        PxbShape sh;
        body_shape(d, &sh);
        if (!shape_same(&sh, &bd->lshape)) {
            pxb_set_shape(bd->b, &sh);
            bd->lshape = sh;
        }
        bd->lsx = d->sx;
        bd->lsy = d->sy;
        bd->lax = d->ax;
        bd->lay = d->ay;
        bd->lshape_gen = d->shape_gen;
    }
    if (bd->kind != PXB_KINEMATIC && (d->x != bd->lx || d->y != bd->ly || d->rot != bd->lrot)) {
        cos_sin_of(d->rot, &c, &s);
        pxb_set_pose(bd->b, d->x, d->y, c, s);
        if (bd->kind == PXB_DYNAMIC && bd->rotate)
            pxb_rot(bd->b, &bd->c0, &bd->s0);
        bd->lx = d->x;
        bd->ly = d->y;
        bd->lrot = d->rot;
    }
    if (bd->kind == PXB_DYNAMIC && (d->dx != bd->ldx || d->dy != bd->ldy || d->drot != bd->ldrot)) {
        pxb_set_velocity(bd->b, d->dx, d->dy, d->drot * (3.14159265358979323846 / 180));
        bd->ldx = d->dx;
        bd->ldy = d->dy;
        bd->ldrot = d->drot;
    }
}

static long steps_of(long f) {
    /* the steps of a world's f-th frame */
    return (long)((long long)f * 240 / px.fps - (long long)(f - 1) * 240 / px.fps);
}

static void on_moved(void *ctx, void *ub, double c, double s) {
    /* a body awake in a step (Box2D's move events): a dynamic one is awake in the frame, and turned in the
       step. A body without a move event did not move in the step: its turn there, atan2(+0, 1), adds
       nothing, so skipping it gives the same sum, bit for bit */
    Body *bd = (Body *)ub;
    (void)ctx;
    if (bd->kind != PXB_DYNAMIC)
        return;
    bd->awake0 = 1;
    if (bd->rotate) {
        bd->turned += atan2(s * bd->c0 - c * bd->s0, c * bd->c0 + s * bd->s0);
        bd->c0 = c;
        bd->s0 = s;
    }
}

static void world_frame(World *w) {
    long n, k;
    int j;
    double T;
    w->frames++;
    n = steps_of(w->frames);
    T = (double)n * PXB_STEP;
    for (j = 0; j < w->nbodies; j++) {
        Body *bd = w->bodies[j];
        Dobj *d = bd->d;
        if (bd->off)
            continue;
        if (bd->kind == PXB_KINEMATIC) {        /* the frame's move as a velocity for its steps */
            double vx = (d->x - bd->lx) / T, vy = (d->y - bd->ly) / T;
            double vr = (d->rot - bd->lrot) * (3.14159265358979323846 / 180) / T;
            pxb_set_velocity(bd->b, isfinite(vx) ? vx : 0, isfinite(vy) ? vy : 0, isfinite(vr) ? vr : 0);
            if (vx != 0 || vy != 0 || vr != 0)
                pxb_wake(bd->b);
        } else if (bd->kind == PXB_DYNAMIC) {
            bd->awake0 = 0;
            bd->turned = 0;                     /* (bd->c0, bd->s0 already holds Box2D's current rotation) */
        }
    }
    for (k = 0; k < n; k++) {                   /* (step by step: in a frame of many steps a body may turn
                                                   half a turn, and wake and sleep again) */
        ntouches = 0;
        pxb_step(w->b, on_event, on_moved, NULL);
        step_done();
    }
    for (j = 0; j < w->nbodies; j++) {
        Body *bd = w->bodies[j];
        Dobj *d = bd->d;
        if (bd->off)
            continue;
        if (bd->kind == PXB_KINEMATIC) {        /* exactly where the program has it */
            double c, s;
            cos_sin_of(d->rot, &c, &s);
            pxb_set_pose(bd->b, d->x, d->y, c, s);
            bd->lx = d->x;
            bd->ly = d->y;
            bd->lrot = d->rot;
        } else if (bd->kind == PXB_DYNAMIC && (bd->awake0 || pxb_awake(bd->b))) {
            /* (awake in a step, or now: a body awake before a step moves in it, so this is awake before or
               after one of the steps, as asked of each of them) */
            double x, y, c, s, vx, vy, vw;
            pxb_get(bd->b, &x, &y, &c, &s, &vx, &vy, &vw);
            d->x = x;
            d->y = y;
            d->dx = vx;
            d->dy = vy;
            if (bd->rotate) {
                d->rot += bd->turned * (180 / 3.14159265358979323846);
                d->drot = vw * (180 / 3.14159265358979323846);
            }
            d->moving = (d->moving & ~7u) | (d->dx != 0 ? 1u : 0) | (d->dy != 0 ? 2u : 0) | (d->drot != 0 ? 4u : 0);
            bd->lx = d->x;
            bd->ly = d->y;
            bd->lrot = d->rot;
            bd->ldx = d->dx;
            bd->ldy = d->dy;
            bd->ldrot = d->drot;
        }
    }
}

static void bodies_frame(void) {
    /* the end of the movement step: the bodies of the worlds shown */
    int k;
    nevs = 0;
    for (k = 0; k < nworlds; k++)
        worlds[k]->shown_now = world_shown(worlds[k]);
    for (k = 0; k < nbodies; k++) {
        Body *bd = bodies[k];
        int shown = bd->w != NULL && bd->w->list == home(bd->d) ? bd->w->shown_now : scene_of(bd->d)->shown;
        if (shown)
            body_sync(bd);
    }
    for (k = 0; k < nworlds; k++)
        if (world_shown(worlds[k]))
            world_frame(worlds[k]);
}

static int body_busy(void) {
    /* a dynamic body that moves (awake) in a world shown */
    int i, j;
    for (i = 0; i < nworlds; i++) {
        const World *w = worlds[i];
        if (!world_shown(w))
            continue;
        for (j = 0; j < w->nbodies; j++) {
            const Body *bd = w->bodies[j];
            if (bd->kind == PXB_DYNAMIC && !bd->off && pxb_awake(bd->b))
                return 1;
        }
    }
    return 0;
}

static const char *call_touch(sf_State *S, const Body *me, int fref, const Body *other, int hit, double nx,
                              double ny, size_t *len) {
    const char *err = NULL;
    cur = scene_of(me->d);                      /* (objects it makes go into its object's scene) */
    if (sf_push(S, sf_getref(S, fref)) != SF_OK || sf_push(S, sf_getref(S, me->ref)) != SF_OK
        || sf_push(S, sf_getref(S, other->ref)) != SF_OK
        || (hit && (sf_pushnum(S, nx) != SF_OK || sf_pushnum(S, ny) != SF_OK))) {
        *len = 17;
        err = "not enough memory";
    } else if (sf_pcall(S, hit ? 4 : 2) != SF_OK)
        err = keep_error(S, len);
    sf_settop(S, 0);
    cur = active;
    return err;
}

const char *px_body_events(sf_State *S, size_t *len) {
    /* the events phase: each pair's onHit / onLeave of this frame's steps, in their order */
    const char *err = NULL;
    int k;
    if (body_oom) {
        body_oom = 0;
        nevs = 0;
        *len = 17;
        return "not enough memory";
    }
    if (nevs == 0)
        return NULL;
    state = S;
    in_phase = 1;
    delivering = 1;
    for (k = 0; k < nevs && err == NULL; k++) {
        Ev e = evs[k];
        int fa, fb;
        if (!e.a->alive || !e.b->alive || e.a->place != e.pa || e.b->place != e.pb)
            continue;                           /* (removed, its body changed, or into another list, before its
                                                   turn) */
        fa = e.hit ? e.a->hitref : e.a->leaveref;
        if (fa > 0)
            err = call_touch(S, e.a, fa, e.b, e.hit, 0.0 - e.nx, 0.0 - e.ny, len);     /* (0 - x: no -0) */
        if (err != NULL || !e.b->alive || e.b->place != e.pb)
            continue;
        fb = e.hit ? e.b->hitref : e.b->leaveref;
        if (fb > 0)
            err = call_touch(S, e.b, fb, e.a, e.hit, e.nx, e.ny, len);
    }
    nevs = 0;
    delivering = 0;
    while (dead != NULL) {
        Body *n = dead->next_dead;
        free(dead);
        dead = n;
    }
    after_phase(S);
    return err;
}

static void bodies_free(void) {
    /* (px_dobj_free) what is left: with no state, the objects were not taken off */
    int k;
    for (k = 0; k < nbodies; k++) {
        if (bodies[k]->b != NULL)
            pxb_body_free(bodies[k]->b);
        bodies[k]->d->body = NULL;
        free(bodies[k]);
    }
    free(bodies);
    bodies = NULL;
    nbodies = capbodies = 0;
    for (k = 0; k < nworlds; k++) {
        pxb_world_free(worlds[k]->b);
        free(worlds[k]->bodies);
        free(worlds[k]);
    }
    free(worlds);
    worlds = NULL;
    nworlds = capworlds = 0;
    free(pairs);
    pairs = NULL;
    npairs = cappairs = 0;
    free(evs);
    evs = NULL;
    nevs = capevs = 0;
    free(touches);
    touches = NULL;
    ntouches = captouches = 0;
    body_oom = 0;
    for (k = 0; k < ntags; k++)
        free(tagname[k]);
    free(tagname);
    free(taglen);
    free(tagbits);
    tagname = NULL;
    taglen = NULL;
    tagbits = NULL;
    ntags = captags = nbits = 0;
    grav_x = grav_y = 0;
    body_ids = 0;
}

void px_body_stats(int *nb, int *nw) {
    *nb = nbodies;
    *nw = nworlds;
}

/* ---------------------------------------------------------------- the shapes on the status layer

   With the status layer shown (`), each body's shape as the physics has it (no wave) and each other
   hit shape that the program set (setHitBox, setHitCircle) as hits sees it, in lines of one point */

static void plot(uint32_t *out, double x, double y, uint32_t color) {
    /* x, y >= 0 here: the conversion is already the floor (no floor() call for each point) */
    if (x >= 0 && y >= 0 && x < px.w && y < px.h)
        out[(size_t)y * (size_t)px.w + (size_t)x] = color;
}

static void line(uint32_t *out, double x0, double y0, double x1, double y1, uint32_t color) {
    /* the part on the screen (a point around it) */
    double dx = x1 - x0, dy = y1 - y0, t0 = 0, t1 = 1, n, k;
    double p[4], q[4];
    int i;
    if (!(isfinite(x0) && isfinite(y0) && isfinite(x1) && isfinite(y1)))
        return;
    p[0] = -dx, q[0] = x0 + 1;
    p[1] = dx, q[1] = px.w + 1 - x0;
    p[2] = -dy, q[2] = y0 + 1;
    p[3] = dy, q[3] = px.h + 1 - y0;
    for (i = 0; i < 4; i++) {
        if (p[i] == 0) {
            if (q[i] < 0)
                return;
        } else {
            double r = q[i] / p[i];
            if (p[i] < 0 ? r > t1 : r < t0)
                return;
            if (p[i] < 0 && r > t0)
                t0 = r;
            else if (p[i] > 0 && r < t1)
                t1 = r;
        }
    }
    if (t0 > 0 || t1 < 1) {
        x1 = x0 + t1 * dx;
        y1 = y0 + t1 * dy;
        x0 += t0 * dx;
        y0 += t0 * dy;
        dx = x1 - x0;
        dy = y1 - y0;
    }
    n = ceil(fabs(dx) > fabs(dy) ? fabs(dx) : fabs(dy));
    for (k = 0; k <= n; k++)
        plot(out, x0 + (n > 0 ? dx * k / n : 0), y0 + (n > 0 ? dy * k / n : 0), color);
}

static void draw_hull(uint32_t *out, const Hull *h, uint32_t color) {
    /* a circle: m lines between the points at the angles 2 pi k / m. Their cos and sin are made once into
       tables (the same values as computing them each time), and each point is worked out once */
    static double co16[17], si16[17], co48[49], si48[49];
    static int made = 0;
    int k;
    if (h->n == 1) {
        int m = h->r < 4 ? 16 : 48;
        const double *co = m == 16 ? co16 : co48, *si = m == 16 ? si16 : si48;
        double x0, y0;
        if (!made) {                            /* (the main thread only: the status layer) */
            for (k = 0; k <= 16; k++) {
                co16[k] = cos(2 * 3.14159265358979323846 * k / 16);
                si16[k] = sin(2 * 3.14159265358979323846 * k / 16);
            }
            for (k = 0; k <= 48; k++) {
                co48[k] = cos(2 * 3.14159265358979323846 * k / 48);
                si48[k] = sin(2 * 3.14159265358979323846 * k / 48);
            }
            made = 1;
        }
        x0 = h->cx + h->r * co[0];
        y0 = h->cy + h->r * si[0];
        for (k = 0; k < m; k++) {
            double x1 = h->cx + h->r * co[k + 1], y1 = h->cy + h->r * si[k + 1];
            line(out, x0, y0, x1, y1, color);
            x0 = x1;
            y0 = y1;
        }
    } else
        for (k = 0; k < h->n; k++)
            line(out, h->x[k], h->y[k], h->x[(k + 1) % h->n], h->y[(k + 1) % h->n], color);
}

static Mat base_world(const Dobj *d) {
    /* world() without the waves: where the physics has it */
    Mat l;
    double s, co;
    sincos_deg(d->rot, &s, &co);
    l.a = co * d->sx;
    l.b = -s * d->sy;
    l.c = s * d->sx;
    l.d = co * d->sy;
    l.tx = d->x;
    l.ty = d->y;
    if (d->parent != NULL) {
        Mat p = world(d->parent);
        return times(&p, &l);
    }
    if (stage_moved(d->stage)) {
        Mat p = stage_mat(d->stage);
        return times(&p, &l);
    }
    return l;
}

static void outline_list(uint32_t *out, const List *l) {
    int k;
    for (k = 0; k < l->n; k++) {
        const Dobj *d = l->items[k];
        Hull h;
        if (d->kind == K_GROUP) {
            outline_list(out, &d->kids);
            continue;
        }
        if (d->kind == K_LIGHT || d->kind == K_OCCLUDER)
            continue;
        if (d->body != NULL) {
            static const uint32_t COL[3] = {0xa0a0a0, 0x50a0ff, 0x60ff60};
            Local s;
            Mat m = base_world(d);
            hit_local(d, &s);
            hull_of(&s, &m, &h);
            draw_hull(out, &h, d->body->sensor ? 0xffd040 : COL[d->body->kind]);
        } else if (d->hitmode != HIT_OWN && seen_hull(d, &h))
            draw_hull(out, &h, 0xffffff);
    }
}

void px_body_outlines(uint32_t *out) {
    int k;
    for (k = 0; k < nroots(); k++)
        if (root_at(k)->shown)
            outline_list(out, &root_at(k)->kids);
}

/* ---------------------------------------------------------------- Stage 3 module-level factory functions */

static void return_wrapped_nmap(sf_Call *c, PxlNormalMap *nm) {
    sf_State *S = sf_state(c);
    if (nm == NULL)
        sf_error(c, "not enough memory");
    pending_nmap = nm;
    if (sf_pushhost(S, "pixel.NormalMap") != SF_OK || sf_pcall(S, 0) != SF_OK) {
        if (pending_nmap != NULL) {
            pxl_nmap_free(pending_nmap);
            pending_nmap = NULL;
        }
        sf_error(c, "not enough memory");
    }
    sf_ret(c, sf_at(S, -1));
}

void px_f_normalFromHeight(sf_Call *c) {
    /* pixel.normalFromHeight(src [, strength]): PNG path, DotMap, Image/Sprite, or 2D number list -> NormalMap */
    sf_Value a = sf_arg(c, 0);
    double strength = finite_num_opt(c, 1, 2.0);
    double *hf = NULL;
    int w = 0, h = 0, y, x;
    PxlNormalMap *nm;
    if (!(strength > 0.0 && strength <= 32.0))
        sf_argerror(c, 1, "must be more than 0 and at most 32");
    if (sf_type(a) == SF_TYPE_STR) {
        const char *path = sf_path(c, 0), *why;
        uint8_t *bytes = NULL, *rgba = NULL;
        size_t n = 0, i;
        why = px_read_whole(c, path, (size_t)64 << 20, (unsigned char **)&bytes, &n);
        if (why != NULL)
            sf_error(c, "cannot read '%s' as PNG: %s", path, why);
        why = px_png_decode(bytes, n, &rgba, &w, &h);
        free(bytes);
        if (why != NULL)
            sf_error(c, "cannot read '%s' as PNG: %s", path, why);
        hf = (double *)malloc((size_t)w * (size_t)h * sizeof(double));
        if (hf == NULL) {
            free(rgba);
            sf_error(c, "not enough memory");
        }
        for (i = 0; i < (size_t)w * (size_t)h; i++) {
            /* as from an Image of the same file: luminance times alpha (a clear point is height 0) */
            const uint8_t *q = rgba + i * 4;
            double lum = (0.299 * q[0] + 0.587 * q[1] + 0.114 * q[2]) / 255.0;
            hf[i] = lum * ((double)q[3] / 255.0);
        }
        free(rgba);
    } else if (sf_type(a) == SF_TYPE_LIST) {
        size_t rows = sf_listlen(a), cols;
        double mx = 0.0;
        if (rows < 1 || rows > MAXSIDE)
            sf_error(c, "argument 1 of pixel.normalFromHeight must hold 1 to %d rows", MAXSIDE);
        if (sf_type(sf_listget(a, 0)) != SF_TYPE_LIST)
            sf_error(c, "argument 1 of pixel.normalFromHeight must be a 2D list of numbers");
        cols = sf_listlen(sf_listget(a, 0));
        if (cols < 1 || cols > MAXSIDE)
            sf_error(c, "argument 1 of pixel.normalFromHeight: row 0 must hold 1 to %d numbers", MAXSIDE);
        w = (int)cols;
        h = (int)rows;
        hf = (double *)malloc((size_t)w * (size_t)h * sizeof(double));
        if (hf == NULL)
            sf_error(c, "not enough memory");
        for (y = 0; y < h; y++) {
            sf_Value row = sf_listget(a, (size_t)y);
            if (sf_type(row) != SF_TYPE_LIST || (int)sf_listlen(row) != w) {
                free(hf);
                sf_error(c, "argument 1 of pixel.normalFromHeight: row %d must have %d numbers", y, w);
            }
            for (x = 0; x < w; x++) {
                sf_Value v = sf_listget(row, (size_t)x);
                double num = sf_tonumber(v);
                if (sf_type(v) != SF_TYPE_NUM || !isfinite(num)) {
                    free(hf);
                    sf_error(c, "argument 1 of pixel.normalFromHeight: row %d, col %d must be a finite number", y, x);
                }
                hf[(size_t)y * (size_t)w + (size_t)x] = num;
                if (fabs(num) > mx) mx = fabs(num);
            }
        }
        if (mx > 1.0) {
            size_t i;
            for (i = 0; i < (size_t)w * (size_t)h; i++)
                hf[i] /= 255.0;
        }
    } else if (sf_type(a) == SF_TYPE_OBJ) {
        const Dobj *d = (const Dobj *)sf_objdata(a);
        if (d != NULL && d->magic == MAGIC && (d->kind == K_DOTMAP || d->kind == K_IMAGE || d->kind == K_SPRITE)) {
            w = d->w;
            h = d->h;
            if (w <= 0 || h <= 0 || (d->kind == K_DOTMAP ? d->pix == NULL : d->pic == NULL))
                sf_error(c, "argument 1 of pixel.normalFromHeight has no pixels");
            hf = (double *)malloc((size_t)w * (size_t)h * sizeof(double));
            if (hf == NULL)
                sf_error(c, "not enough memory");
            for (y = 0; y < h; y++)
                for (x = 0; x < w; x++) {
                    uint32_t p = d->kind == K_DOTMAP
                                     ? d->pix[(size_t)y * (size_t)w + (size_t)x]
                                     : d->pic->pix[((size_t)d->ry + (size_t)y) * (size_t)d->pic->w + (size_t)d->rx + (size_t)x];
                    double al = (double)(p >> 24) / 255.0;
                    double lum = (0.299 * ((p >> 16) & 0xFFu) + 0.587 * ((p >> 8) & 0xFFu) + 0.114 * (p & 0xFFu)) / 255.0;
                    hf[(size_t)y * (size_t)w + (size_t)x] = lum * al;
                }
        } else {
            char got[48];
            got_text(a, got, sizeof got);
            sf_error(c, "argument 1 of pixel.normalFromHeight must be a PNG path, DotMap, Image, Sprite or 2D list (got %s)", got);
        }
    } else {
        char got[48];
        got_text(a, got, sizeof got);
        sf_error(c, "argument 1 of pixel.normalFromHeight must be a PNG path, DotMap, Image, Sprite or 2D list (got %s)", got);
    }
    nm = pxl_nmap_from_height(hf, w, h, strength);
    free(hf);
    return_wrapped_nmap(c, nm);
}

void px_f_normalFromBevel(sf_Call *c) {
    /* pixel.normalFromBevel(src [, depth, strength]): PNG path, Image, Sprite, DotMap, Text or Shape -> NormalMap */
    sf_Value a = sf_arg(c, 0);
    double depth = finite_num_opt(c, 1, 4.0);
    double strength = finite_num_opt(c, 2, 1.5);
    uint8_t *mask = NULL;
    int w = 0, h = 0, y, x;
    PxlNormalMap *nm;
    if (!(depth > 0.0 && depth <= 256.0))
        sf_argerror(c, 1, "must be more than 0 and at most 256");
    if (!(strength > 0.0 && strength <= 32.0))
        sf_argerror(c, 2, "must be more than 0 and at most 32");
    if (sf_type(a) == SF_TYPE_STR) {
        const char *path = sf_path(c, 0), *why;
        uint8_t *bytes = NULL, *rgba = NULL;
        size_t n = 0, i;
        why = px_read_whole(c, path, (size_t)64 << 20, (unsigned char **)&bytes, &n);
        if (why != NULL)
            sf_error(c, "cannot read '%s' as PNG: %s", path, why);
        why = px_png_decode(bytes, n, &rgba, &w, &h);
        free(bytes);
        if (why != NULL)
            sf_error(c, "cannot read '%s' as PNG: %s", path, why);
        mask = (uint8_t *)malloc((size_t)w * (size_t)h);
        if (mask == NULL) {
            free(rgba);
            sf_error(c, "not enough memory");
        }
        for (i = 0; i < (size_t)w * (size_t)h; i++)
            mask[i] = rgba[i * 4 + 3];
        free(rgba);
    } else if (sf_type(a) == SF_TYPE_OBJ) {
        const Dobj *d = (const Dobj *)sf_objdata(a);
        if (d == NULL || d->magic != MAGIC || d->kind == K_GROUP || d->kind == K_LIGHT || d->kind == K_OCCLUDER) {
            char got[48];
            got_text(a, got, sizeof got);
            sf_error(c, "argument 1 of pixel.normalFromBevel must be a PNG path or sized Display object (got %s)", got);
        }
        if ((d->kind == K_IMAGE || d->kind == K_SPRITE) && d->pic != NULL && d->w > 0 && d->h > 0) {
            w = d->w; h = d->h;
            mask = (uint8_t *)malloc((size_t)w * (size_t)h);
            if (mask == NULL) sf_error(c, "not enough memory");
            for (y = 0; y < h; y++)
                for (x = 0; x < w; x++)
                    mask[(size_t)y * (size_t)w + (size_t)x] =
                        (uint8_t)(d->pic->pix[((size_t)d->ry + (size_t)y) * (size_t)d->pic->w + (size_t)d->rx + (size_t)x] >> 24);
        } else if ((d->kind == K_DOTMAP || d->kind == K_TEXT) && d->pix != NULL && d->w > 0 && d->h > 0) {
            w = d->w; h = d->h;
            mask = (uint8_t *)malloc((size_t)w * (size_t)h);
            if (mask == NULL) sf_error(c, "not enough memory");
            for (y = 0; y < h; y++)
                for (x = 0; x < w; x++)
                    mask[(size_t)y * (size_t)w + (size_t)x] = (uint8_t)(d->pix[(size_t)y * (size_t)w + (size_t)x] >> 24);
        } else if (d->kind == K_CIRCLE && d->r >= 0) {
            int r = d->r;
            double rr = (double)r * r + r;
            w = h = 2 * r + 1;
            if (w > MAXSIDE) sf_error(c, "Circle is too large for normalFromBevel (max %d)", MAXSIDE);
            mask = (uint8_t *)malloc((size_t)w * (size_t)h);
            if (mask == NULL) sf_error(c, "not enough memory");
            for (y = 0; y < h; y++)
                for (x = 0; x < w; x++) {
                    double dx = x - r, dy = y - r;
                    mask[(size_t)y * (size_t)w + (size_t)x] = (dx * dx + dy * dy <= rr) ? 255 : 0;
                }
        } else if (d->kind == K_RECT && d->rw > 0 && d->rh > 0) {
            w = d->rw; h = d->rh;
            if (w > MAXSIDE || h > MAXSIDE) sf_error(c, "Rect is too large for normalFromBevel (max %d)", MAXSIDE);
            mask = (uint8_t *)malloc((size_t)w * (size_t)h);
            if (mask == NULL) sf_error(c, "not enough memory");
            memset(mask, 255, (size_t)w * (size_t)h);
        } else if (d->kind == K_SHAPE && d->cells != NULL && d->gw > 0 && d->gh > 0) {
            w = d->gw; h = d->gh;
            mask = (uint8_t *)malloc((size_t)w * (size_t)h);
            if (mask == NULL) sf_error(c, "not enough memory");
            for (y = 0; y < h; y++)
                for (x = 0; x < w; x++)
                    mask[(size_t)y * (size_t)w + (size_t)x] = d->cells[(size_t)y * (size_t)w + (size_t)x] ? 255 : 0;
        } else {
            sf_error(c, "argument 1 of pixel.normalFromBevel has no pixels");
        }
    } else {
        char got[48];
        got_text(a, got, sizeof got);
        sf_error(c, "argument 1 of pixel.normalFromBevel must be a PNG path or sized Display object (got %s)", got);
    }
    nm = pxl_nmap_from_alpha_bevel(mask, w, h, depth, strength);
    free(mask);
    return_wrapped_nmap(c, nm);
}

void px_f_occludersFromGrid(sf_Call *c) {
    /* pixel.occludersFromGrid(grid, tileSize [, opts]):
       grid is a list of strings (non-'.' / non-' ' = solid) or 2D list of bool/num (truthy/nonzero = solid).
       Removes shared internal edges and merges collinear runs into a single pixel.Occluder('segments'). */
    sf_State *S = sf_state(c);
    sf_Value grid = sf_arg(c, 0);
    double tile = sf_num(c, 1);
    size_t rows, cols = 0, r, col;
    uint8_t *solid;
    PxlSeg *segs = NULL;
    int nsegs = 0, k;
    double *pts;
    PxLitExt opts;
    if (sf_type(grid) != SF_TYPE_LIST)
        sf_argerror(c, 0, "must be a list of rows or strings");
    if (!(isfinite(tile) && tile > 0.0 && tile <= 10000.0))
        sf_argerror(c, 1, "must be more than 0 and at most 10000");
    lit_defaults(&opts);                        /* (the options checked before anything is made) */
    if (!sf_isnil(c, 2))
        apply_occ_opts(c, &opts, sf_arg(c, 2), "argument 3 of pixel.occludersFromGrid");
    rows = sf_listlen(grid);
    if (rows < 1 || rows > 512)
        sf_error(c, "argument 1 of pixel.occludersFromGrid must hold 1 to 512 rows");
    {
        sf_Value r0 = sf_listget(grid, 0);
        if (sf_type(r0) == SF_TYPE_STR) {
            sf_tostring(r0, &cols);
        } else if (sf_type(r0) == SF_TYPE_LIST) {
            cols = sf_listlen(r0);
        } else {
            sf_error(c, "argument 1 of pixel.occludersFromGrid: row 0 must be a list or string");
        }
    }
    if (cols < 1 || cols > 512)
        sf_error(c, "argument 1 of pixel.occludersFromGrid: row 0 must hold 1 to 512 columns");
    solid = (uint8_t *)calloc(rows * cols, 1);
    if (solid == NULL)
        sf_error(c, "not enough memory");
    for (r = 0; r < rows; r++) {
        sf_Value rv = sf_listget(grid, r);
        if (sf_type(rv) == SF_TYPE_STR) {
            size_t slen = 0;
            const char *s = sf_tostring(rv, &slen);
            if (slen != cols) {
                free(solid);
                sf_error(c, "argument 1 of pixel.occludersFromGrid: row %lld length %lld differs from row 0 (%lld)",
                         (long long)r, (long long)slen, (long long)cols);
            }
            for (col = 0; col < cols; col++)
                solid[r * cols + col] = (s[col] != '.' && s[col] != ' ' && s[col] != '0') ? 1 : 0;
        } else if (sf_type(rv) == SF_TYPE_LIST) {
            if (sf_listlen(rv) != cols) {
                free(solid);
                sf_error(c, "argument 1 of pixel.occludersFromGrid: row %lld length differs from row 0", (long long)r);
            }
            for (col = 0; col < cols; col++) {
                sf_Value cell = sf_listget(rv, col);
                int on = sf_type(cell) == SF_TYPE_NUM ? (sf_tonumber(cell) != 0.0) : sf_istrue(cell);
                solid[r * cols + col] = (uint8_t)(on ? 1 : 0);
            }
        } else {
            free(solid);
            sf_error(c, "argument 1 of pixel.occludersFromGrid: row %lld must be a list or string", (long long)r);
        }
    }
    if (!pxl_grid_to_segments(solid, (int)cols, (int)rows, tile, &segs, &nsegs)) {
        free(solid);
        sf_error(c, "not enough memory");
    }
    free(solid);
    if (nsegs > PXL_MAX_SEGS) {                 /* (as px.Occluder('segments', ...): none dropped quietly) */
        free(segs);
        sf_error(c, "argument 1 of pixel.occludersFromGrid: the grid's outline has %d segments (max %d); split it "
                    "into several grids", nsegs, PXL_MAX_SEGS);
    }
    pts = nsegs > 0 ? (double *)malloc((size_t)nsegs * 4 * sizeof(double)) : (double *)calloc(4, sizeof(double));
    if (pts == NULL) {
        free(segs);
        sf_error(c, "not enough memory");
    }
    for (k = 0; k < nsegs; k++) {
        pts[k * 4 + 0] = segs[k].x0;
        pts[k * 4 + 1] = segs[k].y0;
        pts[k * 4 + 2] = segs[k].x1;
        pts[k * 4 + 3] = segs[k].y1;
    }
    free(segs);
    pending_occ_pts = pts;
    pending_occ_npts = nsegs * 2;
    if (sf_pushhost(S, "pixel.Occluder") != SF_OK || sf_pcall(S, 0) != SF_OK) {
        if (pending_occ_pts != NULL) {
            free(pending_occ_pts);
            pending_occ_pts = NULL;
            pending_occ_npts = 0;
        }
        sf_error(c, "not enough memory");
    }
    {
        Dobj *occ = (Dobj *)sf_objdata(sf_at(S, -1));
        if (occ != NULL && occ->lit != NULL) {
            occ_opts_copy(occ->lit, &opts);     /* (checked before the Occluder was made) */
            occ->lit->occ_one_sided = 1;
        }
    }
    sf_ret(c, sf_at(S, -1));
}
