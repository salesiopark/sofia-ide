/* The core of the pixel host (규격.md): module pixel's functions, the frame, the font, the buttons, the keys,
   mouse and touch, and frames out (CRC-32, PNG, the error text). The display objects are in px_dobj.c. No OS
   calls: resource files are read through px.read_resource (the host's), frames written through the
   host's open_file. */
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "px_core.h"

PxCore px;

static const char *const BUTTONS[PX_NBUTTONS] = {"left", "right", "up", "down", "a", "b", "x", "y", "start"};

/* ---------------------------------------------------------------- the font

   ASCII 32..126, a glyph of 3 x 5 points in a cell of 4 x 6 (one column and one row of space). Each glyph is
   five rows, one digit a row: 4 the left point, 2 the middle, 1 the right. Drawn for this host. */
static const char *const FONT[95] = {
    "00000", "22202", "55000", "57575", "36236", "51245", "25253", "22000", /*  !"#$%&' */
    "12221", "42224", "05250", "02720", "00024", "00700", "00002", "11244", /* ()*+,-./ */
    "75557", "26227", "71747", "71317", "55711", "74717", "74757", "71122", /* 01234567 */
    "75757", "75717", "02020", "02024", "12421", "07070", "42124", "71302", /* 89:;<=>? */
    "25743", "25755", "65656", "34443", "65556", "74647", "74644", "34553", /* @ABCDEFG */
    "55755", "72227", "11152", "55655", "44447", "57755", "65555", "25552", /* HIJKLMNO */
    "65644", "25563", "65655", "34216", "72222", "55557", "55552", "55775", /* PQRSTUVW */
    "55255", "55222", "71247", "64446", "44211", "31113", "25000", "00007", /* XYZ[\]^_ */
    "42000", "03553", "46556", "03443", "13553", "02743", "12722", "03536", /* `abcdefg */
    "46555", "20222", "10152", "45655", "62227", "07755", "06555", "02552", /* hijklmno */
    "06564", "03531", "03444", "03416", "27221", "05553", "05552", "05577", /* pqrstuvw */
    "05225", "05536", "07367", "32623", "22222", "62326", "06300",          /* xyz{|}~ */
};
static const char UNKNOWN[] = "77777";  /* any other character: a full box */

uint32_t px_next_cp(const char *s, size_t n, size_t *i) {
    /* one code point of UTF-8 (a str is valid UTF-8, 명세 3.2) */
    unsigned char c = (unsigned char)s[*i];
    int k = c < 0x80 ? 0 : c < 0xE0 ? 1 : c < 0xF0 ? 2 : 3;
    uint32_t cp = k == 0 ? c : k == 1 ? (uint32_t)(c & 0x1F) : k == 2 ? (uint32_t)(c & 0x0F) : (uint32_t)(c & 0x07);
    (*i)++;
    while (k-- > 0 && *i < n)
        cp = (cp << 6) | ((unsigned char)s[(*i)++] & 0x3F);
    return cp;
}

const char *px_glyph(uint32_t cp) {
    return cp >= 32 && cp <= 126 ? FONT[cp - 32] : UNKNOWN;
}



/* ---------------------------------------------------------------- the state */

void px_init(int w, int h, int fps, uint32_t background) {
    memset(&px, 0, sizeof px);
    px.w = w;
    px.h = h;
    px.fps = fps;
    px.background = background;
    px.fps_now = px.update_ms = px.draw_ms = px.process_bytes = -1;     /* (not measured) */
    px.in.mx = px.in.my = px.in.rx = px.in.ry = -1;     /* the mouse not seen yet */
}

void px_free(sf_State *S) {
    if (S != NULL && px.update_ref != 0)
        sf_unref(S, px.update_ref);
    px.update_ref = 0;
    px_sound_free(S);
    px_dobj_free(S);
}

/* ---------------------------------------------------------------- buttons */

static int button(sf_Call *c, const char *fn) {
    /* sf_argerror would show only the type (got str): the name itself helps more */
    const char *name = sf_str(c, 0);
    int k = px_button_index(name);
    if (k < 0)
        sf_error(c, "argument 1 of pixel.%s must be a button name: 'left', 'right', 'up', 'down', 'a', 'b', 'x', "
                    "'y', 'start' (got '%s')", fn, name);
    return k;
}

int px_button_index(const char *name) {
    int k;
    for (k = 0; k < PX_NBUTTONS; k++)
        if (strcmp(name, BUTTONS[k]) == 0)
            return k;
    return -1;
}

void px_set_buttons(const int *down) {
    memcpy(px.before, px.down, sizeof px.down);
    memcpy(px.down, down, sizeof px.down);
}

/* ---------------------------------------------------------------- keys, mouse, touch (규격.md 4.1) */

static const char *const KEYS_REST[PX_NKEYS - PX_KEY_LEFT] = {
    "left", "right", "up", "down", "space", "enter", "tab", "backspace", "delete", "insert", "home", "end",
    "pageup", "pagedown", "shift", "ctrl", "alt"};
static const char *const MOUSE[PX_NMOUSE] = {"left", "right", "middle"};
static const char *const PHASE[] = {"begin", "move", "end"};

int px_key_index(const char *name) {
    size_t n = strlen(name);
    int k;
    if (n == 1 && name[0] >= 'a' && name[0] <= 'z')
        return PX_KEY_A + (name[0] - 'a');
    if (n == 1 && name[0] >= '0' && name[0] <= '9')
        return PX_KEY_0 + (name[0] - '0');
    if (n == 2 && name[0] == 'f' && name[1] >= '1' && name[1] <= '9')
        return PX_KEY_F1 + (name[1] - '1');
    if (n == 3 && name[0] == 'f' && name[1] == '1' && name[2] >= '0' && name[2] <= '2')
        return PX_KEY_F1 + 9 + (name[2] - '0');
    for (k = 0; k < PX_NKEYS - PX_KEY_LEFT; k++)
        if (strcmp(name, KEYS_REST[k]) == 0)
            return PX_KEY_LEFT + k;
    return -1;
}

int px_mouse_index(const char *name) {
    int k;
    for (k = 0; k < PX_NMOUSE; k++)
        if (strcmp(name, MOUSE[k]) == 0)
            return k;
    return -1;
}

static void bit_event(unsigned char *b, int down) {
    if (down && !(*b & PX_IN_DOWN))
        *b |= PX_IN_DOWN | PX_IN_PRESSED;
    else if (!down && (*b & PX_IN_DOWN))
        *b = (unsigned char)((*b & ~PX_IN_DOWN) | PX_IN_RELEASED);
}

static int whole(double v) {
    /* a screen coordinate: floored to a whole point (nan as -1; far away kept inside an int) */
    if (!(v == v))
        return -1;
    v = floor(v);
    return v < -1e6 ? -1000000 : v > 1e6 ? 1000000 : (int)v;
}

void px_input_frame(void) {
    PxInput *in = &px.in;
    int k, n = 0;
    for (k = 0; k < PX_NKEYS; k++)
        in->key[k] &= PX_IN_DOWN;
    for (k = 0; k < PX_NMOUSE; k++)
        in->mouse[k] &= PX_IN_DOWN;
    in->wheel = 0;
    in->nclick = 0;
    for (k = 0; k < in->ntouch; k++) {          /* (kept in the order of their ids) */
        PxTouch t = in->touch[k];
        if (t.phase == PX_END)
            continue;                           /* an 'end' is seen on one frame */
        t.phase = t.ended ? PX_END : PX_MOVE;
        t.ended = 0;
        in->touch[n++] = t;
    }
    in->ntouch = n;
}

void px_key_event(int key, int down) {
    if (key >= 0 && key < PX_NKEYS)
        bit_event(&px.in.key[key], down);
}

static void real_left(int down) {
    /* the mouse's own left button (not a finger's) pressed or released: kept for objects (규격.md 4.2) */
    PxInput *in = &px.in;
    if (down == in->rdown)
        return;
    in->rdown = down;
    if (in->nclick < PX_CLICKS) {
        in->click[in->nclick].down = down;
        in->click[in->nclick].x = in->rx;
        in->click[in->nclick++].y = in->ry;
    }
}

static void mouse_at(double x, double y) {
    /* where pixel.mouseX, mouseY say: the mouse's, or the finger's that plays its left button */
    px.in.mx = whole(x);
    px.in.my = whole(y);
}

void px_mouse_event(int button, int down) {
    if (button == PX_MOUSE_LEFT) {
        real_left(down != 0);
        /* BUG-07/N4: left button stays down while either physical left or emulated touch finger is held */
        bit_event(&px.in.mouse[PX_MOUSE_LEFT], px.in.rdown || px.in.mouse_finger != 0);
        if (px.in.rdown)
            mouse_at(px.in.rx, px.in.ry);
    } else if (button >= 0 && button < PX_NMOUSE) {
        bit_event(&px.in.mouse[button], down);
    }
}

void px_mouse_move(double x, double y) {
    px.in.rx = whole(x);
    px.in.ry = whole(y);
    /* While a touch finger owns the emulated left button and physical left is not held, keep mouseX/Y on it */
    if (px.in.mouse_finger == 0 || px.in.rdown)
        mouse_at(x, y);
}

void px_wheel_event(double dy) {
    if (isfinite(dy))
        px.in.wheel += dy;
}

static int held(const PxTouch *t) { return t->phase != PX_END && !t->ended; }

void px_finger_event(uint64_t dev, uint64_t finger, int phase, double x, double y) {
    PxInput *in = &px.in;
    PxTouch *t = NULL;
    int k, n = 0;
    for (k = 0; k < in->ntouch; k++) {
        if (held(&in->touch[k])) {
            n++;
            if (in->touch[k].dev == dev && in->touch[k].finger == finger)
                t = &in->touch[k];
        }
    }
    if (phase == PX_BEGIN && t == NULL) {
        if (n >= PX_TOUCHES || in->ntouch >= 2 * PX_TOUCHES)
            return;                             /* more fingers than PX_TOUCHES: not seen */
        t = &in->touch[in->ntouch++];
        t->dev = dev;
        t->finger = finger;
        t->id = ++in->next_id;
        t->phase = PX_BEGIN;
        t->ended = 0;
        /* the mouse's left button too, unless a mouse button or another finger is down (규격.md 4.1) */
        if (in->mouse_finger == 0 && !(in->mouse[0] & PX_IN_DOWN) && !(in->mouse[1] & PX_IN_DOWN) &&
            !(in->mouse[2] & PX_IN_DOWN)) {
            in->mouse_finger = t->id;
            mouse_at(x, y);
            bit_event(&in->mouse[PX_MOUSE_LEFT], 1);
        }
    }
    if (t == NULL)
        return;
    t->x = whole(x);
    t->y = whole(y);
    if (t->id == in->mouse_finger && !in->rdown)
        mouse_at(x, y);
    if (phase == PX_END) {
        if (t->phase == PX_BEGIN)
            t->ended = 1;                       /* 'begin' on this frame, 'end' on the next */
        else
            t->phase = PX_END;
        if (t->id == in->mouse_finger) {
            in->mouse_finger = 0;
            if (in->rdown)
                mouse_at(in->rx, in->ry);
            /* BUG-07: keep left button held if physical mouse left button is still pressed */
            bit_event(&in->mouse[PX_MOUSE_LEFT], in->rdown);
        }
    }
}

void px_input_release(void) {
    PxInput *in = &px.in;
    int k;
    for (k = 0; k < PX_NKEYS; k++)
        bit_event(&in->key[k], 0);
    real_left(0);
    for (k = 0; k < in->ntouch; k++)
        if (held(&in->touch[k]))
            px_finger_event(in->touch[k].dev, in->touch[k].finger, PX_END, in->touch[k].x, in->touch[k].y);
    for (k = 0; k < PX_NMOUSE; k++)
        bit_event(&in->mouse[k], 0);
}

/* ---------------------------------------------------------------- module pixel (규격.md 6장) */

static void f_width(sf_Call *c) { sf_retnum(c, px.w); }
static void f_height(sf_Call *c) { sf_retnum(c, px.h); }
static void f_frame(sf_Call *c) { sf_retnum(c, (double)px.frame); }
static void f_time(sf_Call *c) { sf_retnum(c, (double)px.frame / px.fps); }
static void f_quit(sf_Call *c) { (void)c; px.quitting = 1; }

static void f_down(sf_Call *c) { sf_retbool(c, px.down[button(c, "down")]); }

static void f_pressed(sf_Call *c) {
    int k = button(c, "pressed");
    sf_retbool(c, px.down[k] && !px.before[k]);
}

static void f_released(sf_Call *c) {
    int k = button(c, "released");
    sf_retbool(c, !px.down[k] && px.before[k]);
}

static int key_arg(sf_Call *c, const char *fn) {
    const char *name = sf_str(c, 0);
    int k = strlen(name) == sf_strlen(c, 0) ? px_key_index(name) : -1;
    if (k < 0)
        sf_error(c, "argument 1 of pixel.%s must be a key name such as 'a', '1', 'f1', 'space', 'shift' (got '%s')",
                 fn, name);
    return k;
}

static int mouse_arg(sf_Call *c, const char *fn) {
    const char *name = sf_str(c, 0);
    int k = strlen(name) == sf_strlen(c, 0) ? px_mouse_index(name) : -1;
    if (k < 0)
        sf_error(c, "argument 1 of pixel.%s must be a mouse button name: 'left', 'right', 'middle' (got '%s')", fn,
                 name);
    return k;
}

static void f_keyDown(sf_Call *c) { sf_retbool(c, px.in.key[key_arg(c, "keyDown")] & PX_IN_DOWN); }
static void f_keyPressed(sf_Call *c) { sf_retbool(c, px.in.key[key_arg(c, "keyPressed")] & PX_IN_PRESSED); }
static void f_keyReleased(sf_Call *c) { sf_retbool(c, px.in.key[key_arg(c, "keyReleased")] & PX_IN_RELEASED); }
static void f_mouseX(sf_Call *c) { sf_retnum(c, px.in.mx); }
static void f_mouseY(sf_Call *c) { sf_retnum(c, px.in.my); }
static void f_mouseDown(sf_Call *c) { sf_retbool(c, px.in.mouse[mouse_arg(c, "mouseDown")] & PX_IN_DOWN); }
static void f_mousePressed(sf_Call *c) { sf_retbool(c, px.in.mouse[mouse_arg(c, "mousePressed")] & PX_IN_PRESSED); }
static void f_mouseReleased(sf_Call *c) {
    sf_retbool(c, px.in.mouse[mouse_arg(c, "mouseReleased")] & PX_IN_RELEASED);
}
static void f_mouseWheel(sf_Call *c) { sf_retnum(c, px.in.wheel); }

static void f_touches(sf_Call *c) {
    /* {{id = 1, x = 120, y = 260, phase = 'begin'}, ...}: in the order of the ids */
    sf_State *S = sf_state(c);
    int k;
    sf_pushlist(S);
    for (k = 0; k < px.in.ntouch; k++) {
        const PxTouch *t = &px.in.touch[k];
        sf_pushdict(S);
        sf_pushnum(S, (double)t->id);
        sf_setkey(S, "id");
        sf_pushnum(S, t->x);
        sf_setkey(S, "x");
        sf_pushnum(S, t->y);
        sf_setkey(S, "y");
        sf_pushstr(S, PHASE[t->phase]);
        sf_setkey(S, "phase");
        sf_append(S);
    }
    sf_ret(c, sf_at(S, -1));
}

static void f_run(sf_Call *c) {
    if (px.update_ref != 0)
        sf_error(c, "pixel.run was already called");
    px.update_ref = sf_ref(sf_state(c), sf_arg(c, 0));
    if (px.update_ref == 0)
        sf_error(c, "not enough memory");
}

static uint32_t color_chan(sf_Call *c, int i) {
    int64_t v = sf_int(c, i);
    if (v < 0 || v > 255)
        sf_argerror(c, i, "must be from 0 to 255");
    return (uint32_t)v;
}

static void f_rgb(sf_Call *c) {
    uint32_t r = color_chan(c, 0), g = color_chan(c, 1), b = color_chan(c, 2);
    sf_retnum(c, (double)((r << 24) | (g << 16) | (b << 8) | 0xFFu));
}

static void f_rgba(sf_Call *c) {
    uint32_t r = color_chan(c, 0), g = color_chan(c, 1), b = color_chan(c, 2), a = color_chan(c, 3);
    sf_retnum(c, (double)((r << 24) | (g << 16) | (b << 8) | a));
}

static void f_mix(sf_Call *c) {
    uint32_t c0 = px_color_arg(c, 0, "pixel.mix"), c1 = px_color_arg(c, 1, "pixel.mix");
    double t = sf_num(c, 2);
    if (!(t == t))
        sf_argerror(c, 2, "must not be nan");
    sf_retnum(c, (double)px_argb_to_rgba(px_mix_argb(c0, c1, t)));
}

static void f_tint(sf_Call *c) {
    uint32_t base = px_color_arg(c, 0, "pixel.tint"), mul = px_color_arg(c, 1, "pixel.tint");
    sf_retnum(c, (double)px_argb_to_rgba(px_mul_argb(base, mul)));
}

static void f_gradient(sf_Call *c) {
    sf_State *S = sf_state(c);
    uint32_t c0 = px_color_arg(c, 0, "pixel.gradient"), c1 = px_color_arg(c, 1, "pixel.gradient");
    int64_t count = sf_int(c, 2), i;
    if (count < 0 || count > 65536)
        sf_argerror(c, 2, "must be from 0 to 65536");
    sf_pushlist(S);
    for (i = 0; i < count; i++) {
        double t = count > 1 ? (double)i / (double)(count - 1) : 0.0;
        sf_pushnum(S, (double)px_argb_to_rgba(px_mix_argb(c0, c1, t)));
        sf_append(S);
    }
    sf_ret(c, sf_at(S, -1));
}

static const sf_Reg PIXEL[] = {
    SF_FUNC("width", f_width, ""), SF_FUNC("height", f_height, ""),
    SF_FUNC("rgb", f_rgb, "iii"), SF_FUNC("rgba", f_rgba, "iiii"),
    SF_FUNC("mix", f_mix, "aan"), SF_FUNC("tint", f_tint, "aa"), SF_FUNC("gradient", f_gradient, "aai"),
    SF_FUNC("down", f_down, "s"), SF_FUNC("pressed", f_pressed, "s"), SF_FUNC("released", f_released, "s"),
    SF_FUNC("frame", f_frame, ""), SF_FUNC("time", f_time, ""), SF_FUNC("quit", f_quit, ""),
    SF_FUNC("run", f_run, "f"),
    SF_FUNC("keyDown", f_keyDown, "s"), SF_FUNC("keyPressed", f_keyPressed, "s"),
    SF_FUNC("keyReleased", f_keyReleased, "s"), SF_FUNC("mouseX", f_mouseX, ""), SF_FUNC("mouseY", f_mouseY, ""),
    SF_FUNC("mouseDown", f_mouseDown, "s"), SF_FUNC("mousePressed", f_mousePressed, "s"),
    SF_FUNC("mouseReleased", f_mouseReleased, "s"), SF_FUNC("mouseWheel", f_mouseWheel, ""),
    SF_FUNC("touches", f_touches, ""), SF_FUNC("goto", px_goto, "c|sn"),
    SF_FUNC("setGravity", px_set_gravity, "nn"), SF_FUNC("getGravityX", px_get_gravity_x, ""),
    SF_FUNC("getGravityY", px_get_gravity_y, ""),
    SF_FUNC("normalFromHeight", px_f_normalFromHeight, "a|n"),
    SF_FUNC("normalFromBevel", px_f_normalFromBevel, "a|nn"),
    SF_FUNC("occludersFromGrid", px_f_occludersFromGrid, "an|d"),
    SF_NUM("INF", HUGE_VAL),           /* pixel.INF: math.HUGE, for counts and loops without end */
    SF_END};

/* ---------------------------------------------------------------- the status layer (규격.md 8장)

   The host's own layer over everything: a dark, half-clear panel at the left top with the screen, the
   frame rate, the frame, the times of a frame, the display objects and the memory. ` shows and hides it.
   It is no display object (the program does not see it, counts do not include it). */

static void shade(uint32_t *out, int x0, int y0, int x1, int y1) {
    int x, y;
    for (y = y0 < 0 ? 0 : y0; y < y1 && y < px.h; y++)
        for (x = x0 < 0 ? 0 : x0; x < x1 && x < px.w; x++) {
            uint32_t o = out[(size_t)y * (size_t)px.w + (size_t)x];
            uint32_t r = ((o >> 16) & 0xFF) * 3 / 10, g = ((o >> 8) & 0xFF) * 3 / 10, b = (o & 0xFF) * 3 / 10;
            out[(size_t)y * (size_t)px.w + (size_t)x] = (r << 16) | (g << 8) | b;    /* 30% of what is below */
        }
}

static void mb(char *s, size_t n, double bytes) {
    if (bytes < 0)
        snprintf(s, n, "-");
    else if (bytes < 1024 * 1024)
        snprintf(s, n, "%.1f KB", bytes / 1024);
    else
        snprintf(s, n, "%.2f MB", bytes / (1024.0 * 1024.0));
}

static void ms(char *s, size_t n, double v) {
    if (v < 0)
        snprintf(s, n, "-");
    else
        snprintf(s, n, "%.2f ms", v);
}

void px_overlay(sf_State *S, uint32_t *out) {
    static const char *const KIND[PX_NKINDS] = {"Image", "DotMap", "Circle", "Rect", "Text", "Group", "Shape",
                                                "Sprite"};
    char lines[14][160], a[24], b[24], c[24];
    int counts[PX_NKINDS], total = 0, k, widest = 0, n = 0, voices, nbodies, nworlds;
    int nlights = 0, noccs = 0, nquads = 0, nlit_groups = 0, lit_fb = 0;
    size_t pictures = 0, sounds;
    px_body_outlines(out);                      /* (the shapes first, under the panel) */
    px_dobj_stats(counts, &pictures);
    px_body_stats(&nbodies, &nworlds);
    px_light_stats(&nlights, &noccs, &nquads, &nlit_groups, &lit_fb);
    for (k = 0; k < PX_NKINDS; k++)
        total += counts[k];
    snprintf(lines[n++], sizeof lines[0], "STATUS  (` to hide)");
    snprintf(lines[n++], sizeof lines[0], "screen %dx%d  background #%06lx", px.w, px.h, (unsigned long)px.background);
    if (px.fps_now < 0)
        snprintf(lines[n++], sizeof lines[0], "fps %d (now -)", px.fps);
    else
        snprintf(lines[n++], sizeof lines[0], "fps %d (now %.1f)", px.fps, px.fps_now);
    snprintf(lines[n++], sizeof lines[0], "frame %ld  time %.2f s", px.frame, (double)px.frame / px.fps);
    ms(a, sizeof a, px.update_ms);
    ms(b, sizeof b, px.draw_ms);
    snprintf(lines[n++], sizeof lines[0], "update %s  draw %s", a, b);
    px_sound_stats(&voices, &sounds);
    snprintf(lines[n++], sizeof lines[0], "objects %d  timers %d  sounds %d", total, px_timer_count(), voices);
    /* three kinds a line (short: 160 points with 4 digits): pictures, shapes, the rest */
    snprintf(lines[n++], sizeof lines[0], "  %s %d  %s %d  %s %d", KIND[0], counts[0], KIND[7], counts[7], KIND[1],
             counts[1]);
    snprintf(lines[n++], sizeof lines[0], "  %s %d  %s %d  %s %d", KIND[2], counts[2], KIND[3], counts[3], KIND[6],
             counts[6]);
    snprintf(lines[n++], sizeof lines[0], "  %s %d  %s %d", KIND[4], counts[4], KIND[5], counts[5]);
    if (nbodies > 0)                            /* (only when there are: the layer of a program without stays) */
        snprintf(lines[n++], sizeof lines[0], "bodies %d  worlds %d", nbodies, nworlds);
    if (nlights > 0 || noccs > 0 || nlit_groups > 0)
        snprintf(lines[n++], sizeof lines[0], "lights %d  occs %d  quads %d%s", nlights, noccs, nquads,
                 lit_fb ? " (fb)" : "");
    mb(a, sizeof a, (double)sf_memused(S));
    mb(b, sizeof b, (double)pictures);
    mb(c, sizeof c, px.process_bytes);
    snprintf(lines[n++], sizeof lines[0], "memory vm %s  points %s", a, b);
    mb(a, sizeof a, (double)sounds);
    snprintf(lines[n++], sizeof lines[0], "memory process %s  sound %s", c, a);  /* (short: 160 points) */
    for (k = 0; k < n; k++) {
        int w = (int)strlen(lines[k]) * PX_FONT_W;
        if (w > widest)
            widest = w;
    }
    if (widest > px.w - 4)
        widest = px.w - 4;
    shade(out, 0, 0, widest + 4, n * PX_FONT_H + 3);
    for (k = 0; k < n; k++)
        px_rgb_text(out, px.w, px.h, 2, 2 + k * PX_FONT_H, px.w, lines[k], strlen(lines[k]),
                    k == 0 ? 0xf7d84a : 0xffffff);
}

int px_register(sf_State *S) {
    int rc = sf_module(S, "pixel", PIXEL);
    if (rc == SF_OK)
        rc = px_dobj_register(S);
    return rc != SF_OK ? rc : px_sound_register(S);
}

/* ---------------------------------------------------------------- frames out: CRC-32, PNG, error text */

static uint32_t crc_table[6][256];

static void crc_init(void) {
    uint32_t i, k;
    if (crc_table[0][1] != 0)
        return;
    for (i = 0; i < 256; i++) {
        uint32_t c = i;
        for (k = 0; k < 8; k++)
            c = c & 1 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
        crc_table[0][i] = c;
    }
    /* Slice k is the contribution of a byte followed by k zero bytes. */
    for (k = 1; k < 6; k++)
        for (i = 0; i < 256; i++) {
            uint32_t c = crc_table[k - 1][i];
            crc_table[k][i] = crc_table[0][c & 255u] ^ (c >> 8);
        }
}

static uint32_t crc_bytes(uint32_t crc, const unsigned char *p, size_t n) {
    crc_init();
    crc = ~crc;
    while (n--)
        crc = crc_table[0][(crc ^ *p++) & 0xFF] ^ (crc >> 8);
    return ~crc;
}

uint32_t px_crc32(const uint32_t *rgb, size_t n) {
    /* Slicing by six: R G B R G B in that order, independent of host byte order and alpha. */
    uint32_t crc = 0xFFFFFFFFu;
    size_t i;
    crc_init();
    for (i = 0; i + 1 < n; i += 2) {
        uint32_t a = rgb[i], b = rgb[i + 1];
        crc = crc_table[5][(crc ^ (a >> 16)) & 255u]
            ^ crc_table[4][((crc ^ a) >> 8) & 255u]
            ^ crc_table[3][((crc >> 16) ^ a) & 255u]
            ^ crc_table[2][((crc >> 24) ^ (b >> 16)) & 255u]
            ^ crc_table[1][(b >> 8) & 255u]
            ^ crc_table[0][b & 255u];
    }
    if (i < n) {
        uint32_t v = rgb[i];
        crc = crc_table[0][(crc ^ (v >> 16)) & 0xFF] ^ (crc >> 8);
        crc = crc_table[0][(crc ^ (v >> 8)) & 0xFF] ^ (crc >> 8);
        crc = crc_table[0][(crc ^ v) & 0xFF] ^ (crc >> 8);
    }
    return ~crc;
}

static void be32(unsigned char *p, uint32_t v) {
    p[0] = (unsigned char)(v >> 24);
    p[1] = (unsigned char)(v >> 16);
    p[2] = (unsigned char)(v >> 8);
    p[3] = (unsigned char)v;
}

static int chunk(FILE *f, const char *type, const unsigned char *data, uint32_t n) {
    unsigned char head[8], tail[4];
    uint32_t crc;
    be32(head, n);
    memcpy(head + 4, type, 4);
    crc = crc_bytes(crc_bytes(0, head + 4, 4), data, n);
    be32(tail, crc);
    return fwrite(head, 1, 8, f) == 8 && (n == 0 || fwrite(data, 1, n, f) == n) && fwrite(tail, 1, 4, f) == 4;
}

int px_write_png(const char *path, const uint32_t *rgb, int w, int h,
                 FILE *(*open_file)(const char *, const char *)) {
    /* RGB, 8 bits; the image data as deflate "stored" blocks (no compression: no zlib needed) */
    static const unsigned char sig[8] = {137, 80, 78, 71, 13, 10, 26, 10};
    size_t row = (size_t)w * 3 + 1, raw = row * (size_t)h, nblocks = raw / 65535 + 1, zn, i, pos, o;
    unsigned char ihdr[13], *z, *data;
    uint32_t a = 1, b = 0;
    FILE *f;
    int ok;
    data = (unsigned char *)malloc(raw);
    zn = 2 + raw + nblocks * 5 + 4;
    z = (unsigned char *)malloc(zn);
    if (data == NULL || z == NULL) {
        free(data);
        free(z);
        return 0;
    }
    for (i = 0; i < (size_t)h; i++) {
        size_t x;
        data[i * row] = 0;                      /* filter: none */
        for (x = 0; x < (size_t)w; x++) {
            uint32_t v = rgb[i * (size_t)w + x];
            data[i * row + 1 + x * 3] = (unsigned char)(v >> 16);
            data[i * row + 2 + x * 3] = (unsigned char)(v >> 8);
            data[i * row + 3 + x * 3] = (unsigned char)v;
        }
    }
    z[0] = 0x78;
    z[1] = 0x01;
    o = 2;
    for (pos = 0; pos < raw || pos == 0; ) {
        size_t len = raw - pos > 65535 ? 65535 : raw - pos;
        z[o++] = pos + len >= raw ? 1 : 0;
        z[o++] = (unsigned char)len;
        z[o++] = (unsigned char)(len >> 8);
        z[o++] = (unsigned char)~len;
        z[o++] = (unsigned char)(~len >> 8);
        memcpy(z + o, data + pos, len);
        o += len;
        pos += len;
        if (len == 0)
            break;
    }
    for (pos = 0; pos < raw; ) {                /* Adler-32 (5552 bytes before a 32-bit sum can overflow) */
        size_t end = raw - pos > 5552 ? pos + 5552 : raw;
        for (; pos < end; pos++) {
            a += data[pos];
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    be32(z + o, (b << 16) | a);
    o += 4;
    be32(ihdr, (uint32_t)w);
    be32(ihdr + 4, (uint32_t)h);
    ihdr[8] = 8;
    ihdr[9] = 2;
    ihdr[10] = ihdr[11] = ihdr[12] = 0;
    f = open_file(path, "wb");
    ok = f != NULL && fwrite(sig, 1, 8, f) == 8 && chunk(f, "IHDR", ihdr, 13) && chunk(f, "IDAT", z, (uint32_t)o) &&
         chunk(f, "IEND", NULL, 0);
    if (f != NULL && fclose(f) != 0)
        ok = 0;
    free(data);
    free(z);
    return ok;
}

int px_rgb_text(uint32_t *rgb, int w, int h, int x, int y, int xmax, const char *s, size_t n, uint32_t color) {
    size_t i = 0;
    int x0 = x, lines = 1;
    while (i < n) {
        uint32_t cp = px_next_cp(s, n, &i);
        const char *g;
        int r, k;
        if (cp == '\n') {
            x = x0;
            y += PX_FONT_H;
            lines++;
            continue;
        }
        if (x + PX_FONT_W > xmax) {             /* wrap at the right edge */
            x = x0;
            y += PX_FONT_H;
            lines++;
        }
        if (rgb != NULL) {
            g = px_glyph(cp);
            for (r = 0; r < 5; r++)
                for (k = 0; k < 3; k++)
                    if (((g[r] - '0') & (4 >> k)) && x + k >= 0 && x + k < w && y + r >= 0 && y + r < h)
                        rgb[(size_t)(y + r) * (size_t)w + (size_t)(x + k)] = color;
        }
        x += PX_FONT_W;
    }
    return lines;
}
