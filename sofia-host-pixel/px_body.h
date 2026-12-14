/* The physics of module pixel (규격.md 5.5): a thin layer over Box2D v3, so that only px_body.c sees Box2D.
   It knows nothing of Sofia or of display objects: worlds, bodies with one shape each, a step, and what
   touched in it. Lengths are points, times seconds; a rotation is its cosine and sine (the caller's, so a
   quarter turn is exact), clockwise on the screen (y down), as the drawing's. */
#ifndef PX_BODY_H
#define PX_BODY_H

#include <stdint.h>

#define PXB_STEP (1.0 / 240)            /* one step of every world: a frame at FPS f is 240 / f of them */
#define PXB_MAX_WORLDS 128              /* Box2D's B2_MAX_WORLDS */
#define PXB_FAR 1e6                     /* a body farther than this from (0, 0) is left out (disabled) */
#define PXB_BIG 1e6                     /* speeds, gravity, damping ...: given to Box2D within +-this */
#define PXB_MAX_SPEED 1e5               /* points a second: Box2D slows a faster body to this */

enum { PXB_STATIC, PXB_KINEMATIC, PXB_DYNAMIC };
enum { PXB_NONE, PXB_BOX, PXB_CIRCLE, PXB_POLY };   /* PXB_NONE: no shape (a size of 0): it touches nothing.
                                                       A box needs a half width and height of 0.05 or more,
                                                       a circle a radius of 0.05; a polygon too small for
                                                       Box2D is its bounding box */

/* a shape in the body's own coordinates (its origin the body's position, before its rotation) */
typedef struct PxbShape {
    int type;
    double cx, cy;                      /* PXB_BOX, PXB_CIRCLE: the center */
    double hw, hh;                      /* PXB_BOX: half its width and height (axis aligned in the body) */
    double r;                           /* PXB_CIRCLE */
    int n;                              /* PXB_POLY: 3..8 corners (a convex polygon) */
    double x[8], y[8];
} PxbShape;

typedef struct PxbDef {
    int type;                           /* PXB_STATIC ... */
    double x, y, c, s;                  /* where, and turned (cosine, sine) */
    double vx, vy, w;                   /* points a second, radians a second */
    double friction, bounce, damping, gravity_scale;
    int fixed_rotation, sensor, one_way;
    int events;                         /* 0: its begins and ends of touching need not be reported, unless the
                                           other body's are (a sensor's are reported all the same) */
    uint64_t category, mask;            /* two bodies touch when each one's category is in the other's mask */
    void *user;                         /* the caller's (given back in the events) */
} PxbDef;

typedef struct PxbWorld PxbWorld;
typedef struct PxbBody PxbBody;

/* what touched in a step: begin (normal from a to b; 0 0 when one is a sensor) or end; a and b are the
   users of the two bodies. Only for bodies that still exist */
enum { PXB_BEGIN, PXB_END };
typedef void (*PxbEvent)(void *ctx, int what, void *a, void *b, double nx, double ny);
/* a body that moved in a step: every body awake in it (also one that fell asleep at its end), and no other.
   user: the body's; (c, s): its turn after the step */
typedef void (*PxbMoved)(void *ctx, void *user, double c, double s);

void pxb_init(void);                    /* once, before the first world */
PxbWorld *pxb_world_new(double gx, double gy);  /* NULL: no more worlds (PXB_MAX_WORLDS), or no memory */
void pxb_world_free(PxbWorld *w);       /* its bodies must be freed first */
void pxb_world_gravity(PxbWorld *w, double gx, double gy);
/* one step of PXB_STEP s; moved for every body that moved (may run on workers in parallel for distinct
   bodies, each body at most once), then ev for every begin and end of touching in Box2D's order (the same
   in every run) */
void pxb_step(PxbWorld *w, PxbEvent ev, PxbMoved moved, void *ctx);

/* NULL: no memory. A place past PXB_FAR is (0, 0); the caller disables such a body */
PxbBody *pxb_body_new(PxbWorld *w, const PxbDef *def, const PxbShape *shape);
void pxb_body_free(PxbBody *b);
void pxb_set_shape(PxbBody *b, const PxbShape *shape);
/* a move, a new shape or filter wakes the body and what touches it (a floor moved away: what slept on it falls) */
void pxb_set_pose(PxbBody *b, double x, double y, double c, double s);
void pxb_set_velocity(PxbBody *b, double vx, double vy, double w);
void pxb_set_filter(PxbBody *b, uint64_t category, uint64_t mask);
void pxb_enable(PxbBody *b, int on);
void pxb_get(const PxbBody *b, double *x, double *y, double *c, double *s, double *vx, double *vy, double *w);
void pxb_rot(const PxbBody *b, double *c, double *s);
int pxb_awake(const PxbBody *b);
void pxb_wake(PxbBody *b);
/* on something: a touching contact whose normal, from the other body to this one, is within 45 degrees of
   (ux, uy) (a unit vector). Sensors make no contacts. -1: no memory */
int pxb_on_ground(const PxbBody *b, double ux, double uy);

#endif
