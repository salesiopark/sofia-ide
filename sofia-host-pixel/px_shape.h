/* The shapes made of corner points (규격.md 6.7): laying a closed polygon on the point grid, and the corner
   points of the shapes pixel makes (Polygon, Star, Heart, RoundRect, Arrow). No SDL, no Sofia. */
#ifndef PX_SHAPE_H
#define PX_SHAPE_H

#include <stddef.h>

#define PXS_MAXSIDE 1024                /* a shape's point grid: at most this many points a side */

/* The points of the polygon xy[0..2n) (x, y pairs, n >= 3), on a grid of its own: cells of one point a side,
   as many as cover its bounding box, centered on it. A cell is inside when its center is (nonzero winding; a center
   on the outline counts as inside); an inside cell is line when its center is nearer than lw to the
   outline (the line is inside the shape, as a Rect's). *cells gets gw * gh bytes, row by row: 0 outside, 1
   fill, 2 line (malloc'd, the caller frees it; NULL when gw or gh is 0: a box of width or height 0 has no
   cells). *ou, *ov: the grid's top left corner from the bounding box's center (-gw / 2, -gh / 2): a shape
   symmetric about its center is symmetric in points. The work is done from the box's corner, so far
   points keep their precision. 1: done; 0: no memory; -1: too big (gw or gh over PXS_MAXSIDE; *gw, *gh
   say how big, at most 10^9). */
int pxs_raster(const double *xy, int n, int lw, int *gw, int *gh, double *ou, double *ov, unsigned char **cells);

/* The corner points of the shapes pixel makes, into out (x, y pairs). Each gives the number of points; with
   out NULL only the number. */
int pxs_polygon(double r, int sides, double *out);              /* a corner straight up */
int pxs_star(double r, int spikes, double ratio, double *out);  /* a spike straight up; inner r * ratio */
int pxs_heart(double r, double *out);                           /* r: half its width, about */
int pxs_roundrect(double w, double h, double cr, double *out);  /* cr: the corners' radius */
int pxs_arrow(double w, double head, double tailw, double tailh, double *out);   /* pointing up; no tail
                                                                                    when tailw or tailh is 0 */

#endif
