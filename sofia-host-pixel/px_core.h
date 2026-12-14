/* The core of the pixel host (규격.md 1장): module pixel, the display objects, the RGB frame, the font, the
   buttons. No OS calls and no SDL here: the window (px_window.c) and the headless mode (pixel.c) only take
   the finished frame; the program's resource files are read through px.read_resource, which the host
   sets. */
#ifndef PX_CORE_H
#define PX_CORE_H

enum { PX_RES_OK, PX_RES_NOFILE, PX_RES_DENIED, PX_RES_REFUSED, PX_RES_TOOBIG, PX_RES_NOMEM };

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#include "sofia.h"

#define PX_AUDIO_RATE 48000             /* the mixed sound: stereo float frames a second (규격.md 7.2) */
#define PX_VOICES 16                    /* sounds at once */
#define PX_MINSIZE 160                  /* WIDTH and HEIGHT: 160..800 (규격.md 2.1) */
#define PX_MAXSIZE 800

enum { PX_LEFT, PX_RIGHT, PX_UP, PX_DOWN, PX_A, PX_B, PX_X, PX_Y, PX_START, PX_NBUTTONS };

/* The keys (규격.md 4.1), in this order: 'a'..'z', '0'..'9', 'f1'..'f12', then the rest */
enum {
    PX_KEY_A = 0, PX_KEY_0 = 26, PX_KEY_F1 = 36, PX_KEY_LEFT = 48, PX_KEY_RIGHT, PX_KEY_UP, PX_KEY_DOWN,
    PX_KEY_SPACE, PX_KEY_ENTER, PX_KEY_TAB, PX_KEY_BACKSPACE, PX_KEY_DELETE, PX_KEY_INSERT, PX_KEY_HOME,
    PX_KEY_END, PX_KEY_PAGEUP, PX_KEY_PAGEDOWN, PX_KEY_SHIFT, PX_KEY_CTRL, PX_KEY_ALT, PX_NKEYS
};
enum { PX_MOUSE_LEFT, PX_MOUSE_RIGHT, PX_MOUSE_MIDDLE, PX_NMOUSE };
#define PX_TOUCHES 10                   /* fingers at once; more are not seen */
enum { PX_BEGIN, PX_MOVE, PX_END };     /* a touch's phase */

/* keys and mouse buttons: bits of a frame */
#define PX_IN_DOWN 1                    /* held now */
#define PX_IN_PRESSED 2                 /* went down this frame */
#define PX_IN_RELEASED 4                /* went up this frame */

typedef struct PxTouch {
    uint64_t dev, finger;               /* the source's (SDL's touch and finger, or the script's number) */
    long id;                            /* 1, 2, ...: never used again in a run */
    int x, y, phase;
    int ended;                          /* lifted on the frame it began: 'begin' now, 'end' the next frame */
} PxTouch;

#define PX_CLICKS 8                     /* presses and releases of the mouse's left button kept for a frame */
typedef struct PxClick {
    int down, x, y;                     /* pressed (1) or released (0), and where */
} PxClick;

typedef struct PxInput {
    unsigned char key[PX_NKEYS], mouse[PX_NMOUSE];
    int mx, my;                         /* the mouse; -1, -1 until it has been seen */
    double wheel;                       /* this frame's, up positive */
    PxTouch touch[2 * PX_TOUCHES];      /* the fingers down, and those lifted this frame */
    int ntouch;
    long next_id;
    long mouse_finger;                  /* the finger that is the mouse's left button (0: none) */
    /* the mouse alone, without the finger that plays its left button (objects that are pressed, 규격.md
       4.2): where it is, its left button held, and that button's presses and releases since the last frame
       in order (more than PX_CLICKS: the last ones are not kept, rdown still says how it is) */
    int rx, ry;
    int rdown;
    PxClick click[PX_CLICKS];
    int nclick;
} PxInput;

typedef struct PxCore {
    int w, h, fps;
    uint32_t background;                /* 0xRRGGBB: config.sf BACKGROUND */
    int down[PX_NBUTTONS], before[PX_NBUTTONS]; /* this frame, the frame before */
    PxInput in;                         /* keys, mouse, touch (규격.md 4.1): fixed at the start of a frame */
    long frame;
    int quitting;
    int update_ref;                     /* pixel.run's function (sf_ref; 0: none) */
    /* the host's: a whole resource file (pixel.Image, pixel.Sound; a relative path, UTF-8) into *bytes
       (malloc, *n bytes) from the resource root: PX_RES_OK, or why not. limit: more is PX_RES_TOOBIG */
    int (*read_resource)(const char *path, size_t limit, unsigned char **bytes, size_t *n);
    /* the status layer (규격.md 8장): shown or not, and what only the host can measure (-1: not measured,
       as in the headless mode, so its frames stay the same from run to run) */
    int overlay;
    double fps_now, update_ms, draw_ms;
    double process_bytes;
    /* sound (규격.md 7.2): audio_on when something mixes it (a sound device, or --audio-out); audio_lock
       (the window's) keeps the audio thread out while the main thread changes the voices */
    int audio_on;
    void (*audio_lock)(int on);
    /* test hook (SOFIA_PIXEL_FORCE_FALLBACK): force OOM full-screen fallback path to verify bit-exact parity */
    int force_fallback;
    int profile;                        /* SOFIA_PIXEL_PROFILE (px_diag_init): the frames' sections are timed */
} PxCore;

extern PxCore px;

void px_init(int w, int h, int fps, uint32_t background);
void px_free(sf_State *S);
int px_register(sf_State *S);           /* module pixel and its classes; SF_OK or the registration code */

/* color helpers (px_dobj.c): '#rrggbb', '#rrggbbaa', or 0xRRGGBBAA <-> internal 0xAARRGGBB */
int px_parse_color(sf_Value v, uint32_t *out_argb);
uint32_t px_color_arg(sf_Call *c, int i, const char *where);
uint32_t px_argb_to_rgba(uint32_t argb);
uint32_t px_mix_argb(uint32_t c0, uint32_t c1, double t);
uint32_t px_mul_argb(uint32_t p, uint32_t mul);

void px_set_buttons(const int *down);   /* a new frame's buttons (the old ones become "before") */
int px_button_index(const char *name);  /* -1: not a button name */
int px_key_index(const char *name);     /* -1: not a key name */
int px_mouse_index(const char *name);   /* -1: not a mouse button name */

/* Keys, mouse and touch (규격.md 4.1). At the start of a frame px_input_frame; then what happened since the
   last frame, in order (the window's events, or the scripts of the headless mode). A key or button that
   went down and up in that time is pressed and released on the frame, not down. Coordinates are the
   screen's (the window turns them so: letterbox off), floored to whole points. */
void px_input_frame(void);
void px_key_event(int key, int down);
void px_mouse_event(int button, int down);
void px_mouse_move(double x, double y);
void px_wheel_event(double dy);
void px_finger_event(uint64_t dev, uint64_t finger, int phase, double x, double y);  /* PX_BEGIN, _MOVE, _END */
void px_input_release(void);            /* all keys and buttons up, all fingers lifted (the window lost focus) */

/* A frame (규격.md 7장). px_update: every display object's update(dt) method, in drawing order; NULL, or
   the error's message (good until the next phase). px_timers: then the timers that fire this frame (the
   same). px_has_updates: is there anything to call (pixel.run's function, an update method, a timer that
   runs)? px_compose: the background, then every display object,
   as 0xRRGGBB, w * h words. */
const char *px_update(sf_State *S, size_t *len);
const char *px_timers(sf_State *S, size_t *len);
void px_move(void);                     /* each object's changes a second, for one frame (its first step) */
int px_has_updates(sf_State *S);
void px_compose(uint32_t *out);
/* a resource file whole through px.read_resource (px_dobj.c): NULL, or "it is too large"; the other reasons
   stop with the file module's words */
const char *px_read_whole(sf_Call *c, const char *path, size_t limit, unsigned char **bytes, size_t *n);
/* Scenes (규격.md 7.3): pixel.goto, and the frame's last step after px_timers (the switch it asked for, the
   end of a transition); NULL or the error's message */
void px_goto(sf_Call *c);
const char *px_scenes(sf_State *S, size_t *len);
/* removeWhenOut (규격.md 5장): the frame's last step, after px_scenes: the objects out of the screen removed */
void px_remove_outs(sf_State *S);
void px_overlay(sf_State *S, uint32_t *out);  /* the status layer over the frame (when px.overlay) */

uint32_t px_crc32(const uint32_t *rgb, size_t n);   /* of the R, G, B bytes in order */

/* Diagnostics (px_dobj.c), from the environment pixel.c reads before the first frame; none of them changes a
   pixel. SOFIA_PIXEL_PROFILE=1: where the frames' time goes, by section, to stderr at the end (px_diag_report):
   the host's sections below (wall time on the main thread, px_prof_add) and px_compose's own, with the drawing
   workers' CPU time per section of the band work (px_light.h PXL_PROF_*). SOFIA_PIXEL_LIGHT_PLAIN=1: the
   reference paths for lit images, layer composition, point / spot rows and soft shadows.
   SOFIA_PIXEL_LIGHT_CHECK=1: the span clips checked pixel by pixel against the whole spans
   (px_diag_report: 1 when one was wrong). */
enum { PX_PROF_UPDATE, PX_PROF_COMPOSE, PX_PROF_FLATTEN, PX_PROF_PREP, PX_PROF_BANDS, PX_PROF_FALLBACK,
       PX_PROF_CRC, PX_PROF_PRESENT, PX_PROF_NMAIN };
void px_diag_init(int profile, int plain, int check);
uint64_t px_prof_tick(void);
void px_prof_add(int section, uint64_t ticks);  /* (main thread) */
void px_prof_frame(void);                       /* a frame begins */
int px_diag_report(void);

int px_write_png(const char *path, const uint32_t *rgb, int w, int h,
                 FILE *(*open_file)(const char *, const char *));

/* the built-in font (규격.md 4.5): ASCII 32..126, a glyph of 3 x 5 points in a cell of 4 x 6 */
#define PX_FONT_W 4
#define PX_FONT_H 6
uint32_t px_next_cp(const char *s, size_t n, size_t *i);   /* one code point of UTF-8 */
const char *px_glyph(uint32_t cp);      /* five rows, one digit a row: 4 left, 2 middle, 1 right */
int px_rgb_text(uint32_t *rgb, int w, int h, int x, int y, int xmax, const char *s, size_t n, uint32_t color);

/* objects that are pressed (규격.md 4.2): onTouch and onTap of the frame's presses, moves and releases (the
   mouse's left button, then each finger), after px_body_events; NULL or the error's message */
const char *px_pointer_events(sf_State *S, size_t *len);

/* px_dobj.c */
int px_dobj_register(sf_State *S);
void px_dobj_free(sf_State *S);
#define PX_NKINDS 8                       /* Image DotMap Circle Rect Text Group Shape Sprite */
void px_dobj_stats(int *counts, size_t *bytes);   /* objects on the screen by kind (PX_NKINDS), their
                                                     points' bytes (each shared picture once) */
int px_timer_count(void);                         /* timers that have not ended (paused ones too) */
/* the physics (규격.md 5.5): pixel.setGravity, getGravityX, getGravityY; the events phase right after
   px_move (each onHit and onLeave of the frame's steps; NULL or the error's message); the bodies' and hit
   shapes' lines on the status layer; the bodies and their worlds */
void px_set_gravity(sf_Call *c);
void px_get_gravity_x(sf_Call *c);
void px_get_gravity_y(sf_Call *c);
const char *px_body_events(sf_State *S, size_t *len);
void px_body_outlines(uint32_t *out);
void px_body_stats(int *bodies, int *worlds);
void px_light_stats(int *lights, int *occs, int *quads, int *lit_groups, int *fallback);
/* Stage 3 lighting module-level factory functions (implemented in px_dobj.c) */
void px_f_normalFromHeight(sf_Call *c);
void px_f_normalFromBevel(sf_Call *c);
void px_f_occludersFromGrid(sf_Call *c);

/* px_sound.c: pixel.Sound. px_sound_frame at the start of every frame (voices whose time is over go);
   px_sound_mix fills frames stereo frames, -1..1 (the audio thread with the lock held, or the main thread) */
int px_sound_register(sf_State *S);
void px_sound_frame(sf_State *S);
void px_sound_mix(float *out, int frames);
void px_sound_free(sf_State *S);
void px_sound_stats(int *voices, size_t *bytes);  /* voices playing, their sounds' bytes */

#endif
