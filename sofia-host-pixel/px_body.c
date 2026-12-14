/* The physics of module pixel over Box2D v3 (px_body.h). Box2D is used as it comes (build.py builds it
   apart, C17, its SIMD (SSE2 on x86-64, AVX2 picked at run time where the CPU has it; Neon on ARM64), no
   fused multiply-add): the workers of px_window.c as its task system (one for all the worlds), sleeping
   on, continuous collision on, 16 points a meter (b2SetLengthUnitsPerMeter: Box2D's tolerances in
   points), every step 1/240 s with one sub-step. Box2D gives the same results with any number of workers
   (its order is the order things were made in).

   Everything given to Box2D is finite and within its float range: speeds, gravity and the like within
   +-PXB_BIG, places within PXB_FAR (the caller disables a body past it), and every id Box2D gives back is
   checked. A body has always one Box2D shape. A size of 0 keeps the last shape (or a dot) with a filter
   that touches nothing, so that its touching ends as any other (Box2D reports the end of a contact of a
   shape that still exists; one of a destroyed shape names an id that is gone).

   A one-way shape (a platform) is let through from below: the pre-solve callback drops its contact unless
   the other body is above it (the normal within 45 degrees of the platform's up, its own rotation's), not
   going up from it where they touch (the speeds of the two at that point, so a turning platform's end
   counts its turning) faster than a body at rest (the contact pushes a resting body up by a little), and
   not deeper in it than the step's own movement explains (a body that came up through it and fell back
   stays falling). The two callbacks run on the workers: they only read the two
   bodies, which do not change in that part of the step (the pre-solve one in the finding of contacts; the
   continuous one only against a static body, as no body is a bullet). A one-way body's contacts are not
   recycled (Box2D keeps a contact's points while the two hardly move, and then skips the pre-solve
   callback: a body resting on a platform would keep a contact the callback dropped, or the other way).

   Box2D reports the begins and ends of touching only for the bodies that ask for them (PxbDef.events, the
   caller's onHit and onLeave), so that a pile of bodies nobody listens to costs nothing there; what moved
   in a step comes from its move events (the bodies awake in it), not from asking every body. */
#include <math.h>
#include <stdlib.h>

#include "box2d/box2d.h"
#include "px_body.h"
#include "px_window.h"

struct PxbWorld {
    b2WorldId id;
};

struct PxbBody {
    b2BodyId id;
    b2ShapeId shape;
    int live, type, sensor, one_way, events;    /* live: the shape touches (0: a size of 0) */
    double friction, bounce;
    uint64_t category, mask;
    void *user;
};

static int nworlds;

#define PXB_REST_SPEED 0.8f             /* points a second: slower is at rest (Box2D's sleep threshold, 0.05 m/s) */

void pxb_init(void) {
    b2SetLengthUnitsPerMeter(16.0f);
}

static float fl(double v, double lim) {
    /* v for Box2D: nan 0, else within +-lim */
    if (!(v == v))
        return 0.0f;
    return (float)(v > lim ? lim : v < -lim ? -lim : v);
}

static b2Rot rot_of(double c, double s) {
    /* the caller's cosine and sine (exact for quarter turns), as Box2D's normalized float rotation */
    b2Rot q;
    double n = sqrt(c * c + s * s);
    if (!(n > 0) || !isfinite(n)) {
        q.c = 1;
        q.s = 0;
        return q;
    }
    q.c = (float)(c / n);
    q.s = (float)(s / n);
    return q;
}

static int let_through(const PxbBody *plat, const PxbBody *other, b2Vec2 n, float deepest, b2Pos at) {
    /* 1: the platform does not hold the other body this step. n: from the platform to the other body; at:
       where they touch */
    b2Rot q = b2Body_GetRotation(plat->id);
    b2Vec2 up, vp = b2Body_GetWorldPointVelocity(plat->id, at), vo = b2Body_GetWorldPointVelocity(other->id, at);
    float rise, allow;
    up.x = q.s;                                 /* (0, -1) turned with it */
    up.y = -q.c;
    if (n.x * up.x + n.y * up.y < 0.7071f)
        return 1;                               /* not on its top */
    rise = (vo.x - vp.x) * up.x + (vo.y - vp.y) * up.y;
    if (rise > PXB_REST_SPEED)
        return 1;                               /* going up from it (not a body at rest on it, which the
                                                   contact pushes up by a little) */
    allow = 1.0f + 2.0f * (-rise) * (float)PXB_STEP;
    return deepest < -allow;                    /* deeper than this step's fall: it came from below */
}

static void presolve(b2ShapeId sa, b2ShapeId sb, b2Manifold *m, void *ctx) {
    PxbBody *a = (PxbBody *)b2Shape_GetUserData(sa), *b = (PxbBody *)b2Shape_GetUserData(sb);
    float deepest = 0;
    int k, kd = 0;
    b2Pos at;
    (void)ctx;
    if (a == NULL || b == NULL || a->one_way == b->one_way || m->pointCount == 0)
        return;
    for (k = 0; k < m->pointCount; k++)
        if (m->points[k].separation < deepest) {
            deepest = m->points[k].separation;
            kd = k;
        }
    /* (anchorA is from body A's origin here: Box2D moves it to the center of mass after this callback) */
    at = b2OffsetPos(b2Body_GetPosition(b2Shape_GetBody(sa)), m->points[kd].anchorA);
    if (a->one_way ? let_through(a, b, m->normal, deepest, at)
                   : let_through(b, a, (b2Vec2){-m->normal.x, -m->normal.y}, deepest, at))
        m->pointCount = 0;
}

static bool precontinuous(b2ShapeId sa, b2ShapeId sb, b2Pos point, b2Vec2 normal, void *ctx) {
    PxbBody *a = (PxbBody *)b2Shape_GetUserData(sa), *b = (PxbBody *)b2Shape_GetUserData(sb);
    (void)ctx;
    if (a == NULL || b == NULL || a->one_way == b->one_way)
        return true;
    return a->one_way ? !let_through(a, b, normal, 0, point)
                      : !let_through(b, a, (b2Vec2){-normal.x, -normal.y}, 0, point);
}

static void *task_start(b2TaskCallbackFcn *task, void *task_ctx, void *user) {
    (void)user;
    return pxw_job_start(task, task_ctx);
}

static void task_finish(void *job, void *user) {
    (void)user;
    pxw_job_finish(job);
}

PxbWorld *pxb_world_new(double gx, double gy) {
    b2WorldDef def;
    PxbWorld *w;
    if (nworlds >= PXB_MAX_WORLDS)
        return NULL;
    w = (PxbWorld *)malloc(sizeof *w);
    if (w == NULL)
        return NULL;
    def = b2DefaultWorldDef();
    def.gravity.x = fl(gx, PXB_BIG);
    def.gravity.y = fl(gy, PXB_BIG);
    def.workerCount = pxw_jobs();
    if (def.workerCount > 1) {
        def.enqueueTask = task_start;
        def.finishTask = task_finish;
    }
    def.enableSleep = true;
    def.enableContinuous = true;
    def.maximumLinearSpeed = (float)PXB_MAX_SPEED;   /* (Box2D's own is 400 m/s, 6400 points a second) */
    w->id = b2CreateWorld(&def);
    if (!b2World_IsValid(w->id)) {
        free(w);
        return NULL;
    }
    b2World_SetPreSolveCallback(w->id, presolve, precontinuous, w);
    nworlds++;
    return w;
}

void pxb_world_free(PxbWorld *w) {
    if (w == NULL)
        return;
    b2DestroyWorld(w->id);
    free(w);
    nworlds--;
}

void pxb_world_gravity(PxbWorld *w, double gx, double gy) {
    b2Vec2 g;
    g.x = fl(gx, PXB_BIG);
    g.y = fl(gy, PXB_BIG);
    b2World_SetGravity(w->id, g);
}

static void *user_of(b2ShapeId s) {
    PxbBody *b;
    if (!b2Shape_IsValid(s))
        return NULL;
    b = (PxbBody *)b2Shape_GetUserData(s);
    return b != NULL ? b->user : NULL;
}

typedef struct MoveJob {
    const b2BodyMoveEvent *ev;
    int n;
    PxbMoved moved;
    void *ctx;
} MoveJob;

static void move_chunk(void *v, int t, int k) {
    const MoveJob *j = (const MoveJob *)v;
    int a = t * 128, b = a + 128, i;
    (void)k;
    if (b > j->n)
        b = j->n;
    for (i = a; i < b; i++) {
        const PxbBody *body = (const PxbBody *)j->ev[i].userData;
        if (body != NULL)
            j->moved(j->ctx, body->user, j->ev[i].transform.q.c, j->ev[i].transform.q.s);
    }
}

void pxb_step(PxbWorld *w, PxbEvent ev, PxbMoved moved, void *ctx) {
    b2ContactEvents ce;
    b2SensorEvents se;
    b2BodyEvents be;
    int k;
    b2World_Step(w->id, (float)PXB_STEP, 1);
    be = b2World_GetBodyEvents(w->id);
    if (be.moveCount >= 256 && pxw_workers() > 1) {
        MoveJob mj;
        int ntasks = (be.moveCount + 127) / 128, nw = pxw_workers();
        mj.ev = be.moveEvents;
        mj.n = be.moveCount;
        mj.moved = moved;
        mj.ctx = ctx;
        if (nw > ntasks)
            nw = ntasks;
        pxw_parallel(move_chunk, &mj, ntasks, nw);
    } else {
        for (k = 0; k < be.moveCount; k++) {
            const PxbBody *b = (const PxbBody *)be.moveEvents[k].userData;
            if (b != NULL)
                moved(ctx, b->user, be.moveEvents[k].transform.q.c, be.moveEvents[k].transform.q.s);
        }
    }
    /* the ends first: a contact made again in a step (a shape changed) ends and begins in that step, in this
       order */
    ce = b2World_GetContactEvents(w->id);
    se = b2World_GetSensorEvents(w->id);
    for (k = 0; k < ce.endCount; k++) {
        void *a = user_of(ce.endEvents[k].shapeIdA), *b = user_of(ce.endEvents[k].shapeIdB);
        if (a != NULL && b != NULL)
            ev(ctx, PXB_END, a, b, 0, 0);
    }
    for (k = 0; k < se.endCount; k++) {
        void *a = user_of(se.endEvents[k].sensorShapeId), *b = user_of(se.endEvents[k].visitorShapeId);
        if (a != NULL && b != NULL)
            ev(ctx, PXB_END, a, b, 0, 0);
    }
    for (k = 0; k < ce.beginCount; k++) {
        const b2ContactBeginTouchEvent *e = &ce.beginEvents[k];
        void *a = user_of(e->shapeIdA), *b = user_of(e->shapeIdB);
        double nx = 0, ny = 0;
        if (a == NULL || b == NULL)
            continue;
        if (b2Contact_IsValid(e->contactId)) {
            b2ContactData cd = b2Contact_GetData(e->contactId);
            int same = B2_ID_EQUALS(cd.shapeIdA, e->shapeIdA);
            nx = same ? cd.manifold.normal.x : -cd.manifold.normal.x;
            ny = same ? cd.manifold.normal.y : -cd.manifold.normal.y;
        }
        ev(ctx, PXB_BEGIN, a, b, nx + 0.0, ny + 0.0);     /* (+ 0.0: no -0) */
    }
    for (k = 0; k < se.beginCount; k++) {
        void *a = user_of(se.beginEvents[k].sensorShapeId), *b = user_of(se.beginEvents[k].visitorShapeId);
        if (a != NULL && b != NULL)
            ev(ctx, PXB_BEGIN, a, b, 0, 0);
    }
}

static int make_polygon(const PxbShape *s, b2Polygon *out) {
    /* 0: no polygon (too small, or too far) */
    if (s->type == PXB_BOX) {
        b2Vec2 c;
        if (!(s->hw >= 0.05 && s->hh >= 0.05 && s->hw < PXB_FAR && s->hh < PXB_FAR && fabs(s->cx) < PXB_FAR &&
              fabs(s->cy) < PXB_FAR))
            return 0;
        c.x = (float)s->cx;
        c.y = (float)s->cy;
        *out = b2MakeOffsetBox((float)s->hw, (float)s->hh, c, b2Rot_identity);
        return 1;
    } else {
        b2Vec2 pts[8] = {{0, 0}}, c;
        b2Hull hull;
        double x0 = HUGE_VAL, x1 = -HUGE_VAL, y0 = HUGE_VAL, y1 = -HUGE_VAL;
        int k;
        if (s->n < 3)
            return 0;
        for (k = 0; k < s->n && k < 8; k++) {
            if (!(fabs(s->x[k]) < PXB_FAR && fabs(s->y[k]) < PXB_FAR))
                return 0;
            pts[k].x = (float)s->x[k];
            pts[k].y = (float)s->y[k];
            x0 = fmin(x0, s->x[k]);
            x1 = fmax(x1, s->x[k]);
            y0 = fmin(y0, s->y[k]);
            y1 = fmax(y1, s->y[k]);
        }
        hull = b2ComputeHull(pts, k);
        if (hull.count >= 3) {
            *out = b2MakePolygon(&hull, 0.0f);
            return 1;
        }
        if (!((x1 - x0) / 2 >= 0.05 && (y1 - y0) / 2 >= 0.05))
            return 0;
        if (x1 - x0 > 1 || y1 - y0 > 1)
            return 0;                           /* (a long thin one, a sliver on a diagonal: its box would be far too big) */
        /* (Box2D welds corners nearer than its slop: a speck of a polygon is a box) */
        c.x = (float)((x0 + x1) / 2);
        c.y = (float)((y0 + y1) / 2);
        *out = b2MakeOffsetBox((float)((x1 - x0) / 2), (float)((y1 - y0) / 2), c, b2Rot_identity);
        return 1;
    }
}

static int make_circle(const PxbShape *s, b2Circle *out) {
    if (!(s->r >= 0.05 && s->r < PXB_FAR && fabs(s->cx) < PXB_FAR && fabs(s->cy) < PXB_FAR))
        return 0;
    out->center.x = (float)s->cx;
    out->center.y = (float)s->cy;
    out->radius = (float)s->r;
    return 1;
}

static void wake_touching(PxbBody *b) {
    /* b and the bodies touching it (before b moves or changes: what slept on it must fall) */
    b2ContactData some[16], *cd = some;
    int cap, n, k;
    if (!b2Body_IsEnabled(b->id))
        return;
    if (b->type != PXB_STATIC)
        b2Body_SetAwake(b->id, true);
    cap = b2Body_GetContactCapacity(b->id);
    if (cap > 16 && (cd = (b2ContactData *)malloc((size_t)cap * sizeof *cd)) == NULL) {
        cd = some;
        cap = 16;                               /* (no memory: the first 16) */
    }
    n = b2Body_GetContactData(b->id, cd, cap > 16 ? cap : 16);
    for (k = 0; k < n; k++) {
        b2BodyId ba = b2Shape_GetBody(cd[k].shapeIdA), bb = b2Shape_GetBody(cd[k].shapeIdB);
        b2BodyId o = B2_ID_EQUALS(ba, b->id) ? bb : ba;
        if (b2Body_GetType(o) != b2_staticBody)
            b2Body_SetAwake(o, true);
    }
    if (cd != some)
        free(cd);
}

static void filter_now(PxbBody *b) {
    b2Filter f = b2DefaultFilter();
    f.categoryBits = b->live ? b->category : 0;
    f.maskBits = b->live ? b->mask : 0;
    b2Shape_SetFilter(b->shape, f);
}

static int put_shape(PxbBody *b, const PxbShape *s, int first) {
    /* the body's one shape: changed in place (its contacts begin again in the next step, which the caller
       sees as an end and a begin in the same step), or made (first). No shape: the last one, or a dot, with
       a filter that touches nothing. 0: Box2D made no shape */
    b2Polygon poly;
    b2Circle circle;
    int kind = PXB_NONE, was = b->live;
    if ((s->type == PXB_BOX || s->type == PXB_POLY) && make_polygon(s, &poly))
        kind = PXB_POLY;
    else if (s->type == PXB_CIRCLE && make_circle(s, &circle))
        kind = PXB_CIRCLE;
    if (first) {
        b2ShapeDef def = b2DefaultShapeDef();
        if (kind == PXB_NONE) {
            circle.center.x = circle.center.y = 0.0f;
            circle.radius = 0.05f;
        }
        b->live = kind != PXB_NONE;
        def.userData = b;
        def.material.friction = fl(b->friction, PXB_BIG);
        def.material.restitution = fl(b->bounce, PXB_BIG);
        def.density = 1.0f;
        def.filter.categoryBits = b->live ? b->category : 0;
        def.filter.maskBits = b->live ? b->mask : 0;
        def.isSensor = b->sensor != 0;
        def.enableSensorEvents = true;
        def.enableContactEvents = b->events != 0;
        def.enablePreSolveEvents = b->one_way != 0;
        b->shape = kind == PXB_POLY ? b2CreatePolygonShape(b->id, &def, &poly) : b2CreateCircleShape(b->id, &def, &circle);
        return b2Shape_IsValid(b->shape);
    }
    wake_touching(b);
    if (kind == PXB_NONE) {
        if (was) {
            b->live = 0;
            filter_now(b);                      /* (its contacts end: reported after the next step) */
        }
        return 1;
    }
    if (kind == PXB_POLY)
        b2Shape_SetPolygon(b->shape, &poly);
    else
        b2Shape_SetCircle(b->shape, &circle);
    if (b->type == PXB_DYNAMIC)
        b2Body_UpdateMassFromShapes(b->id);
    if (!was) {
        b->live = 1;
        filter_now(b);
    }
    return 1;
}

PxbBody *pxb_body_new(PxbWorld *w, const PxbDef *d, const PxbShape *shape) {
    b2BodyDef def = b2DefaultBodyDef();
    PxbBody *b = (PxbBody *)calloc(1, sizeof *b);
    int far = !(fabs(d->x) < PXB_FAR && fabs(d->y) < PXB_FAR);
    if (b == NULL)
        return NULL;
    b->type = d->type;
    b->sensor = d->sensor;
    b->one_way = d->one_way;
    b->events = d->events;
    b->friction = d->friction;
    b->bounce = d->bounce;
    b->category = d->category;
    b->mask = d->mask;
    b->user = d->user;
    def.type = d->type == PXB_DYNAMIC ? b2_dynamicBody : d->type == PXB_KINEMATIC ? b2_kinematicBody : b2_staticBody;
    def.position.x = far ? 0.0f : (float)d->x;
    def.position.y = far ? 0.0f : (float)d->y;
    def.rotation = rot_of(d->c, d->s);
    if (d->type != PXB_STATIC) {
        def.linearVelocity.x = fl(d->vx, PXB_BIG);
        def.linearVelocity.y = fl(d->vy, PXB_BIG);
        def.angularVelocity = d->fixed_rotation ? 0.0f : fl(d->w, PXB_BIG);
    }
    def.linearDamping = d->damping > 0 ? fl(d->damping, PXB_BIG) : 0.0f;
    def.gravityScale = fl(d->gravity_scale, PXB_BIG);
    def.motionLocks.angularZ = d->fixed_rotation != 0;
    def.enableContactRecycling = d->one_way == 0;
    def.userData = b;
    b->id = b2CreateBody(w->id, &def);
    if (!b2Body_IsValid(b->id)) {
        free(b);
        return NULL;
    }
    if (!put_shape(b, shape, 1)) {
        b2DestroyBody(b->id);
        free(b);
        return NULL;
    }
    return b;
}

void pxb_body_free(PxbBody *b) {
    if (b == NULL)
        return;
    b2DestroyBody(b->id);                       /* (its shape too; what touched it wakes) */
    free(b);
}

void pxb_set_shape(PxbBody *b, const PxbShape *shape) {
    put_shape(b, shape, 0);
}

void pxb_set_pose(PxbBody *b, double x, double y, double c, double s) {
    b2Pos p, o = b2Body_GetPosition(b->id);
    b2Rot q = rot_of(c, s), r = b2Body_GetRotation(b->id);
    int moved;
    p.x = fl(x, PXB_FAR);
    p.y = fl(y, PXB_FAR);
    moved = fabs(p.x - o.x) > 1e-3 || fabs(p.y - o.y) > 1e-3 || fabs(q.c - r.c) > 1e-6 || fabs(q.s - r.s) > 1e-6;
    if (moved)                                  /* (not a kinematic body put back exactly where its steps took it) */
        wake_touching(b);
    b2Body_SetTransform(b->id, p, q);
    if (moved && b->type != PXB_STATIC && b2Body_IsEnabled(b->id))
        b2Body_SetAwake(b->id, true);           /* (SetTransform does not wake: a sleeping box set in the air) */
}

void pxb_set_velocity(PxbBody *b, double vx, double vy, double w) {
    b2Vec2 v;
    if (b->type == PXB_STATIC)
        return;
    v.x = fl(vx, PXB_BIG);
    v.y = fl(vy, PXB_BIG);
    b2Body_SetLinearVelocity(b->id, v);
    if (!b2Body_GetMotionLocks(b->id).angularZ)
        b2Body_SetAngularVelocity(b->id, fl(w, PXB_BIG));
}

void pxb_set_filter(PxbBody *b, uint64_t category, uint64_t mask) {
    if (b->category == category && b->mask == mask)
        return;
    b->category = category;
    b->mask = mask;
    if (b->live) {
        wake_touching(b);
        filter_now(b);
    }
}

void pxb_enable(PxbBody *b, int on) {
    if (on)
        b2Body_Enable(b->id);
    else {
        wake_touching(b);
        b2Body_Disable(b->id);
    }
}

void pxb_get(const PxbBody *b, double *x, double *y, double *c, double *s, double *vx, double *vy, double *w) {
    b2Pos p = b2Body_GetPosition(b->id);
    b2Rot q = b2Body_GetRotation(b->id);
    b2Vec2 v = b2Body_GetLinearVelocity(b->id);
    *x = p.x;
    *y = p.y;
    *c = q.c;
    *s = q.s;
    *vx = v.x;
    *vy = v.y;
    *w = b2Body_GetAngularVelocity(b->id);
}

void pxb_rot(const PxbBody *b, double *c, double *s) {
    b2Rot q = b2Body_GetRotation(b->id);
    *c = q.c;
    *s = q.s;
}

int pxb_awake(const PxbBody *b) {
    return b2Body_IsEnabled(b->id) && b2Body_IsAwake(b->id);
}

void pxb_wake(PxbBody *b) {
    if (b->type != PXB_STATIC && b2Body_IsEnabled(b->id))
        b2Body_SetAwake(b->id, true);
}

#define PXB_GROUND_GAP 0.1f                /* points: touching for isOnGround (Box2D's slop is 0.08) */

int pxb_on_ground(const PxbBody *b, double ux, double uy) {
    b2ContactData some[16], *cd = some;
    int cap = b2Body_GetContactCapacity(b->id), n, k, on = 0;
    if (cap > 16 && (cd = (b2ContactData *)malloc((size_t)cap * sizeof *cd)) == NULL)
        return -1;
    n = b2Body_GetContactData(b->id, cd, cap > 16 ? cap : 16);
    for (k = 0; k < n && !on; k++) {
        double nx = cd[k].manifold.normal.x, ny = cd[k].manifold.normal.y;
        int i, near = 0;
        for (i = 0; i < cd[k].manifold.pointCount; i++)
            near |= cd[k].manifold.points[i].separation <= PXB_GROUND_GAP;
        if (!near)
            continue;                           /* (only near: Box2D's speculative points reach 0.32 points
                                                   out; or let through by a platform) */
        if (!B2_ID_EQUALS(b2Shape_GetBody(cd[k].shapeIdB), b->id)) {
            nx = -nx;                           /* (the normal goes from A to B: this body is A) */
            ny = -ny;
        }
        on = nx * ux + ny * uy > 0.7071;
    }
    if (cd != some)
        free(cd);
    return on;
}
