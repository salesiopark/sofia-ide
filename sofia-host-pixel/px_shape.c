/* The shapes made of corner points (규격.md 6.7): see px_shape.h. */
#include <math.h>
#include <stdlib.h>

#include "px_shape.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif
#define EPS 1e-7                        /* a center this near the outline is on it */

typedef struct Cross {
    double x;
    int dir;                            /* +1 an edge going down the screen, -1 going up */
} Cross;

static int by_x(const void *a, const void *b) {
    double p = ((const Cross *)a)->x, q = ((const Cross *)b)->x;
    return p < q ? -1 : p > q;
}

static double to_segment(double px, double py, double x0, double y0, double x1, double y1) {
    /* the distance from (px, py) to the segment (x0, y0)-(x1, y1) */
    double dx = x1 - x0, dy = y1 - y0, l = dx * dx + dy * dy, t = 0;
    if (l > 0) {
        t = ((px - x0) * dx + (py - y0) * dy) / l;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
    }
    return hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

static size_t near_edge(unsigned char *c, int w, int h, double gx, double gy, double x0, double y0, double x1,
                        double y1, double rad, int line) {
    /* The cells of the grid (its top left corner at gx, gy) near the edge (x0, y0)-(x1, y1). line 0, the
       outline: empty cells whose center is within rad of it become inside (1); line 1: inside cells nearer
       than rad become line (2). Each row near the edge looks only at the cells near the part of the edge
       inside the band yc - rad .. yc + rad. Gives the number of cells changed */
    double ylo = y0 < y1 ? y0 : y1, yhi = y0 < y1 ? y1 : y0;
    int i, j, j0 = (int)floor(ylo - rad - gy - 0.5), j1 = (int)ceil(yhi + rad - gy - 0.5);
    size_t changed = 0;
    for (j = j0 < 0 ? 0 : j0; j <= j1 && j < h; j++) {
        double yc = gy + j + 0.5, ta = 0, tb = 1, xa, xb;
        int i0, i1;
        if (y1 != y0) {
            ta = (yc - rad - y0) / (y1 - y0);
            tb = (yc + rad - y0) / (y1 - y0);
            if (ta > tb) {
                double t = ta;
                ta = tb;
                tb = t;
            }
            ta = ta < 0 ? 0 : ta;
            tb = tb > 1 ? 1 : tb;
            if (ta > tb)
                continue;
        } else if (!(fabs(y0 - yc) <= rad))
            continue;
        xa = x0 + ta * (x1 - x0);
        xb = x0 + tb * (x1 - x0);
        if (xa > xb) {
            double t = xa;
            xa = xb;
            xb = t;
        }
        i0 = (int)floor(xa - rad - gx - 0.5);
        i1 = (int)ceil(xb + rad - gx - 0.5);
        for (i = i0 < 0 ? 0 : i0; i <= i1 && i < w; i++) {
            unsigned char *p = &c[(size_t)j * w + i];
            double d;
            if (*p != (line ? 1 : 0))
                continue;
            d = to_segment(gx + i + 0.5, yc, x0, y0, x1, y1);
            if (line ? d < rad - EPS : d <= rad) {
                *p = line ? 2 : 1;
                changed++;
            }
        }
    }
    return changed;
}

static int cells_for(double len) {
    /* the cells that cover a length (a hair over a whole number is that number); a huge length 10^9 */
    return len <= 1e9 ? (int)ceil(len - EPS) < 0 ? 0 : (int)ceil(len - EPS) : 1000000000;
}


int pxs_raster(const double *xy, int n, int lw, int *gw, int *gh, double *ou, double *ov, unsigned char **cells) {
    double bx = xy[0], by = xy[1], ex = xy[0], ey = xy[1], gx, gy;
    unsigned char *c;
    Cross *cr;
    int i, j, k, w, h;
    for (k = 1; k < n; k++) {
        double x = xy[2 * k], y = xy[2 * k + 1];
        bx = x < bx ? x : bx;
        ex = x > ex ? x : ex;
        by = y < by ? y : by;
        ey = y > ey ? y : ey;
    }
    w = cells_for(ex - bx);
    h = cells_for(ey - by);
    *gw = w;
    *gh = h;
    if (w > PXS_MAXSIDE || h > PXS_MAXSIDE)
        return -1;
    /* the grid centered on the bounding box: a shape symmetric about its center is symmetric in points too */
    *ou = -w / 2.0;
    *ov = -h / 2.0;
    *cells = NULL;
    if (w == 0 || h == 0)               /* no cells: nothing drawn, as a Rect of width or height 0 */
        return 1;
    /* from here on the coordinates are from the box's top left corner (bx, by): small, so the half-cell centers
       keep their precision far from the origin; (gx, gy) is the grid's top left corner */
#define X(k) (xy[2 * ((k) % n)] - bx)
#define Y(k) (xy[2 * ((k) % n) + 1] - by)
    gx = (ex - bx) / 2 - w / 2.0;
    gy = (ey - by) / 2 - h / 2.0;
    c = (unsigned char *)calloc((size_t)w * (size_t)h, 1);
    cr = (Cross *)malloc((size_t)n * sizeof(Cross));
    if (c == NULL || cr == NULL) {
        free(c);
        free(cr);
        return 0;
    }
    /* the fill, a row of centers at a time: where the edges cross the row (each edge from its upper end, its
       lower end left out), and the winding left of a center */
    for (j = 0; j < h; j++) {
        double yc = gy + j + 0.5;
        int nc = 0, wind = 0, at = 0;
        for (k = 0; k < n; k++) {
            double x0 = X(k), y0 = Y(k), x1 = X(k + 1), y1 = Y(k + 1);
            if (y0 <= yc && yc < y1)
                cr[nc].dir = 1;
            else if (y1 <= yc && yc < y0)
                cr[nc].dir = -1;
            else
                continue;
            cr[nc++].x = x0 + (yc - y0) * (x1 - x0) / (y1 - y0);
        }
        qsort(cr, (size_t)nc, sizeof(Cross), by_x);
        for (i = 0; i < w; i++) {
            while (at < nc && cr[at].x < gx + i + 0.5)
                wind += cr[at++].dir;
            if (wind != 0)
                c[(size_t)j * w + i] = 1;
        }
    }
    /* the outline: a center on an edge (within EPS of it, its ends included) is inside too */
    for (k = 0; k < n; k++)
        near_edge(c, w, h, gx, gy, X(k), Y(k), X(k + 1), Y(k + 1), EPS, 0);
    /* the line: inside cells nearer than lw to an edge. No inside center is farther from the outline than half
       the box's smaller side: a line thicker than that is all of it. Done when no fill is left */
    if (lw > 0) {
        size_t fill = 0, all = (size_t)w * (size_t)h, q;
        for (q = 0; q < all; q++)
            fill += c[q] == 1;
        if (lw > (w < h ? w : h) / 2.0 + 1) {
            for (q = 0; q < all; q++)
                c[q] = c[q] == 1 ? 2 : c[q];
            fill = 0;
        }
        for (k = 0; fill > 0 && k < n; k++)
            fill -= near_edge(c, w, h, gx, gy, X(k), Y(k), X(k + 1), Y(k + 1), lw, 1);
    }
#undef X
#undef Y
    free(cr);
    *cells = c;
    return 1;
}

static double snap(double v) {
    /* a hair off a whole number (sin and cos of the corners' angles): the whole number; never -0 */
    double r = nearbyint(v);
    return fabs(v - r) <= 1e-9 ? r + 0.0 : v;
}

static void put(double *out, int k, double x, double y) {
    if (out != NULL) {
        out[2 * k] = snap(x);
        out[2 * k + 1] = snap(y);
    }
}

int pxs_polygon(double r, int sides, double *out) {
    int k;
    for (k = 0; k < sides; k++) {
        double a = 2 * M_PI * k / sides;
        put(out, k, r * sin(a), -r * cos(a));
    }
    return sides;
}

int pxs_star(double r, int spikes, double ratio, double *out) {
    int k;
    for (k = 0; k < 2 * spikes; k++) {
        double a = M_PI * k / spikes, q = k % 2 == 0 ? r : r * ratio;
        put(out, k, q * sin(a), -q * cos(a));
    }
    return 2 * spikes;
}

int pxs_heart(double r, double *out) {
    /* x = 16 sin^3 t, y = -12 cos t + 5 cos 2t + 2 cos 3t + cos 4t (as luasopia's), 0.059 r a unit */
    int m = (int)(r * 4), k;
    double g = r * 0.059;
    m = m < 32 ? 32 : m > 1440 ? 1440 : m;
    for (k = 0; k < m; k++) {
        double t = -M_PI + 2 * M_PI * k / m, s = sin(t);
        put(out, k, 16 * s * s * s * g, (-12 * cos(t) + 5 * cos(2 * t) + 2 * cos(3 * t) + cos(4 * t)) * g);
    }
    return m;
}

int pxs_roundrect(double w, double h, double cr, double *out) {
    /* clockwise from the top left corner's arc; each corner a quarter circle of q segments */
    static const double CX[4] = {-1, 1, 1, -1}, CY[4] = {-1, -1, 1, 1};
    double lim = (w < h ? w : h) / 2;
    int q, k, i, n = 0;
    cr = cr < 0 ? 0 : cr > lim ? lim : cr;
    if (cr <= 0) {
        for (k = 0; k < 4; k++)
            put(out, k, CX[k] * w / 2, CY[k] * h / 2);
        return 4;
    }
    q = (int)ceil(cr * 1.5);
    q = q < 2 ? 2 : q > 256 ? 256 : q;
    for (k = 0; k < 4; k++) {
        /* the side before arc k: top (k 1), right (2), bottom (3), left (0, before the first: the last arc's
           end left out); with no length, the arc's first point is the end of the one before */
        double cx = CX[k] * (w / 2 - cr), cy = CY[k] * (h / 2 - cr), a0 = M_PI + k * M_PI / 2;
        int flatw = w - 2 * cr <= 1e-9, flath = h - 2 * cr <= 1e-9;
        int from = k > 0 && (k % 2 == 1 ? flatw : flath), to = k == 3 && flath ? q - 1 : q;
        for (i = from; i <= to; i++) {
            double a = a0 + (M_PI / 2) * i / q;
            put(out, n++, cx + cr * cos(a), cy + cr * sin(a));
        }
    }
    return n;
}

int pxs_arrow(double w, double head, double tailw, double tailh, double *out) {
    tailw = tailw > w ? w : tailw;
    if (tailw <= 0 || tailh <= 0) {     /* no tail: the head alone (not a line down from it) */
        put(out, 0, 0, 0);
        put(out, 1, w / 2, head);
        put(out, 2, -w / 2, head);
        return 3;
    }
    put(out, 0, 0, 0);
    put(out, 1, w / 2, head);
    put(out, 2, tailw / 2, head);
    put(out, 3, tailw / 2, head + tailh);
    put(out, 4, -tailw / 2, head + tailh);
    put(out, 5, -tailw / 2, head);
    put(out, 6, -w / 2, head);
    return 7;
}
