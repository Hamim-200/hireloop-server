import express from 'express';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import Stripe from 'stripe';
import 'dotenv/config'

const app = express();
const port = process.env.PORT || 5000;

// Stripe is created lazily so the server still boots without a key (local dev
// without payments configured) and fails only when a payment is attempted.
let stripeClient = null;
const getStripe = () => {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  if (!stripeClient) stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY);
  return stripeClient;
};

// Middleware
app.use(express.json());
app.use(cors());


// Prefer a single connection string when the host provides one; otherwise
// build it from DB_USER/DB_PASS (the setup used by this course project).
const mongoUri =
  process.env.MONGODB_URI ||
  `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.tv7vq2y.mongodb.net/`;

const client = new MongoClient(mongoUri);








export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectedClient = await connectToMongoDB();
const database = connectedClient.db("hireloopdb");
const users = database.collection("user");
const sessions = database.collection("session");
const jobs = database.collection("jobs");
const applications = database.collection("applications");
const payments = database.collection("payments");

// ---- Auth: better-auth session tokens ----
//
// The Next app runs better-auth and stores sessions in the shared `session`
// collection. Server actions forward `session.session.token` as a Bearer
// token; these middlewares resolve it back to the real user document so no
// route has to trust ids sent by the browser.

const sendUnauthorized = (res) =>
  res.status(401).send({ message: 'Unauthorized' });
const sendForbidden = (res) => res.status(403).send({ message: 'Forbidden' });

const verifyToken = async (req, res, next) => {
  const header = req.headers.authorization ?? '';
  const [scheme, rawToken] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer') return sendUnauthorized(res);

  const token = (rawToken ?? '').trim();
  if (!token) return sendUnauthorized(res);

  try {
    const session = await sessions.findOne({ token });
    if (!session) return sendUnauthorized(res);

    // better-auth stores expiresAt as a Date; reject stale sessions even if
    // the client still holds the token.
    if (
      session.expiresAt &&
      new Date(session.expiresAt).getTime() < Date.now()
    ) {
      return sendUnauthorized(res);
    }

    // better-auth stores `userId` as an ObjectId with the Mongo adapter (older
    // sessions may still hold a hex string), so accept both shapes.
    const userId =
      session.userId instanceof ObjectId
        ? session.userId
        : ObjectId.isValid(session.userId)
          ? new ObjectId(session.userId)
          : null;
    if (!userId) return sendUnauthorized(res);

    const user = await users.findOne({ _id: userId });
    if (!user) return sendUnauthorized(res);

    req.user = user;
    req.session = session;
    next();
  } catch {
    sendUnauthorized(res);
  }
};

/** Role guard — always mount after `verifyToken`. */
const verifyRole = (role) => (req, res, next) =>
  req.user?.role === role ? next() : sendForbidden(res);

const verifyAdmin = verifyRole('admin');
const verifyRecruiter = verifyRole('recruiter');
const verifySeeker = verifyRole('seeker');

/** Jobs a recruiter may manage: only the posts they created. */
const recruiterJobFilter = (owner) => ({ recruiterId: owner });

/** Jobs a free recruiter may publish before upgrading (mirrors lib/plans). */
const FREE_JOB_LIMIT = 3;

app.get('/', (req, res) => {
  res.send('Hireloop Server Running Fine');
});

// Admin-only user directory. The admin dashboard reads Mongo directly, but
// the endpoint stays available (and protected) for API consumers.
app.get('/users', verifyToken, verifyAdmin, async (req, res) => {
  const cursor = users.find({});
  const result = await cursor.toArray();
  res.send(result)
});

// Premium flag for one user — used by the apply gate and the billing page.
// Deliberately projected so the rest of the user document stays private.
app.get('/users/:id/premium', async (req, res) => {
  try {
    const user = await users.findOne(
      { _id: new ObjectId(req.params.id) },
      { projection: { premium: 1 } }
    );
    if (!user) {
      return res.status(404).send({ error: 'User not found' });
    }
    res.send({ premium: Boolean(user.premium) })
  } catch {
    res.status(400).send({ error: 'Invalid user id' });
  }
});

// Role management for the admin User Management table. Roles are validated
// against the same enum declared in the client's `lib/auth.ts`.
const USER_ROLES = ['seeker', 'recruiter', 'admin'];

app.patch('/users/:id/role', verifyToken, verifyAdmin, async (req, res) => {
  const { role } = req.body ?? {};

  if (!USER_ROLES.includes(role)) {
    return res.status(400).send({ error: 'Invalid role' });
  }

  try {
    const result = await users.updateOne(
      { _id: new ObjectId(req.params.id) },
      { $set: { role } }
    );
    if (!result.matchedCount) {
      return res.status(404).send({ error: 'User not found' });
    }
    res.send(result)
  } catch {
    res.status(400).send({ error: 'Invalid user id' });
  }
});

// ---- Jobs (recruiter dashboard + public job board) ----

/** Escape user input before it becomes a RegExp (search safety). */
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Normalise a repeated query param into an array of strings. */
const asArray = (value) => {
  if (value == null) return [];
  return (Array.isArray(value) ? value : [value]).map(String).filter(Boolean);
};

// List job posts, newest first. Supports the public browse-jobs filters:
// ?q=&location=&jobType=&category=&isRemote=remote
app.get('/jobs', async (req, res) => {
  const filter = {};
  const { q, location, jobType, category, isRemote } = req.query;

  if (q) {
    const rx = new RegExp(escapeRegex(String(q)), 'i');
    filter.$or = [
      { title: rx },
      { companyName: rx },
      { category: rx },
      { location: rx },
    ];
  }

  if (location) {
    filter.location = new RegExp(escapeRegex(String(location)), 'i');
  }

  const types = asArray(jobType);
  if (types.length === 1) filter.jobType = types[0];
  else if (types.length > 1) filter.jobType = { $in: types };

  const categories = asArray(category);
  if (categories.length === 1) filter.category = categories[0];
  else if (categories.length > 1) filter.category = { $in: categories };

  if (isRemote === 'true' || isRemote === 'remote') {
    filter.isRemote = true;
  }

  // Per-recruiter scoping for the Manage Jobs table and admin filters. Only
  // posts created by that recruiter match — legacy unowned jobs are excluded.
  if (req.query.recruiterId) {
    filter.recruiterId = String(req.query.recruiterId);
  }

  const result = await jobs.find(filter).sort({ postedAt: -1 }).toArray();
  res.send(result)
});

// Create a job post from the "Post a New Job" form (JobFormData). The owner
// comes from the verified session token, never from the request body.
app.post('/jobs', verifyToken, verifyRecruiter, async (req, res) => {
  const recruiterId = String(req.user._id);

  // Enforce the free-plan allowance server-side so the UI gate cannot be
  // bypassed by calling the API directly. Premium recruiters post freely.
  if (!req.user.premium) {
    const used = await jobs.countDocuments({ recruiterId });
    if (used >= FREE_JOB_LIMIT) {
      return res.status(402).send({
        error: `Free accounts can post ${FREE_JOB_LIMIT} jobs. Upgrade to Hireloop Pro for unlimited job posts.`,
        upgrade: true,
      });
    }
  }

  const job = {
    ...req.body,
    recruiterId,
    applicants: 0,
    status: 'active',
    postedAt: new Date().toISOString(),
  };
  const result = await jobs.insertOne(job);
  res.send(result)
});

// Jobs owned by the signed-in recruiter (Manage Jobs). Declared before
// `/jobs/:id` so Express does not treat "mine" as a job id.
app.get('/jobs/mine', verifyToken, verifyRecruiter, async (req, res) => {
  const result = await jobs
    .find({ recruiterId: String(req.user._id) })
    .sort({ postedAt: -1 })
    .toArray();
  res.send(result)
});

// Get a single job post by id (used by the edit page)
app.get('/jobs/:id', async (req, res) => {
  try {
    const job = await jobs.findOne({ _id: new ObjectId(req.params.id) });
    if (!job) {
      return res.status(404).send({ error: 'Job not found' });
    }
    res.send(job)
  } catch {
    res.status(400).send({ error: 'Invalid job id' });
  }
});

// Update a job post. Only the fields the form owns are writable — server
// managed fields (applicants, status, postedAt) are left untouched. Recruiters
// may edit only their own posts; admins may edit any.
app.patch('/jobs/:id', verifyToken, async (req, res) => {
  const editableFields = [
    'title',
    'companyName',
    'category',
    'jobType',
    'isRemote',
    'location',
    'deadline',
    'minSalary',
    'maxSalary',
    'salaryFrequency',
    'responsibilities',
    'requirements',
  ];
  const updates = Object.fromEntries(
    Object.entries(req.body).filter(([key]) => editableFields.includes(key))
  );

  try {
    const query = { _id: new ObjectId(req.params.id) };
    const job = await jobs.findOne(query, { projection: { recruiterId: 1 } });
    if (!job) {
      return res.status(404).send({ error: 'Job not found' });
    }

    const userId = String(req.user._id);
    const isAdmin = req.user.role === 'admin';
    const isOwner = job.recruiterId === userId;
    if (!isAdmin && !(req.user.role === 'recruiter' && isOwner)) {
      return sendForbidden(res);
    }

    const result = await jobs.updateOne(query, { $set: updates });
    res.send(result)
  } catch {
    res.status(400).send({ error: 'Invalid job id' });
  }
});

// Delete a job post by id — same ownership rule as editing.
app.delete('/jobs/:id', verifyToken, async (req, res) => {
  try {
    const query = { _id: new ObjectId(req.params.id) };
    const job = await jobs.findOne(query, { projection: { recruiterId: 1 } });
    if (!job) {
      return res.status(404).send({ error: 'Job not found' });
    }

    const userId = String(req.user._id);
    const isAdmin = req.user.role === 'admin';
    const isOwner = job.recruiterId === userId;
    if (!isAdmin && !(req.user.role === 'recruiter' && isOwner)) {
      return sendForbidden(res);
    }

    const result = await jobs.deleteOne(query);
    res.send(result)
  } catch {
    res.status(400).send({ error: 'Invalid job id' });
  }
});

// ---- Applications (seeker dashboard + Apply Now) ----

/** Applications a free seeker may submit before upgrading (mirrors lib/plans). */
const FREE_APPLICATION_LIMIT = 2;

/**
 * Build the Mongo filter for application reads, scoped by the caller's role:
 *  - seekers only ever see their own applications,
 *  - recruiters only the applications for jobs they posted,
 *  - admins may filter freely.
 * Sends the error response and returns null when the request is not allowed.
 */
const applicationFilterFor = async (req, res) => {
  const { jobId, applicantId, status, archived } = req.query;
  const filter = {};

  if (jobId) filter.jobId = String(jobId);
  if (status) filter.status = String(status);
  if (archived === 'true') filter.archived = true;
  if (archived === 'false') filter.archived = false;

  const userId = String(req.user._id);

  if (req.user.role === 'seeker') {
    filter.applicantId = userId;
    return filter;
  }

  if (req.user.role === 'recruiter') {
    if (applicantId) filter.applicantId = String(applicantId);

    if (jobId) {
      let job = null;
      try {
        job = await jobs.findOne(
          { _id: new ObjectId(String(jobId)) },
          { projection: { recruiterId: 1 } }
        );
      } catch {
        // fall through to the not-found response below
      }
      if (!job) {
        res.status(404).send({ error: 'Job not found' });
        return null;
      }
      if (job.recruiterId !== userId) {
        sendForbidden(res);
        return null;
      }
      return filter;
    }

    const ownedJobs = await jobs
      .find(recruiterJobFilter(userId), { projection: { _id: 1 } })
      .toArray();
    filter.jobId = { $in: ownedJobs.map((job) => String(job._id)) };
    return filter;
  }

  // Admin: explicit filters are allowed.
  if (applicantId) filter.applicantId = String(applicantId);
  if (!jobId && req.query.recruiterId) {
    const ownedJobs = await jobs
      .find(recruiterJobFilter(String(req.query.recruiterId)), {
        projection: { _id: 1 },
      })
      .toArray();
    filter.jobId = { $in: ownedJobs.map((job) => String(job._id)) };
  }
  return filter;
};

// List applications, newest first. Used by My Applications
// (?applicantId=…), the recruiter overview and per-job review (?jobId=…), and
// the "already applied?" check. The filter is scoped to the caller's role.
app.get('/applications', verifyToken, async (req, res) => {
  const filter = await applicationFilterFor(req, res);
  if (!filter) return;

  const result = await applications
    .find(filter)
    .sort({ appliedAt: -1 })
    .toArray();
  res.send(result)
});

// Count applications matching the same role-scoped filters — used by the
// free-plan gate and the billing page (no need to download every row).
app.get('/applications/count', verifyToken, async (req, res) => {
  const filter = await applicationFilterFor(req, res);
  if (!filter) return;

  const count = await applications.countDocuments(filter);
  res.send({ count })
});

// Create an application snapshot from the job detail page. The applicant
// identity comes from the verified token, so it cannot be spoofed.
app.post('/applications', verifyToken, verifySeeker, async (req, res) => {
  const jobId = req.body?.jobId;
  const applicantId = String(req.user._id);
  const email = req.user.email;

  if (!jobId || !email) {
    return res.status(400).send({ error: 'jobId is required' });
  }

  try {
    // One application per (job, seeker) pair.
    const existing = await applications.findOne({ jobId, applicantId });
    if (existing) {
      return res
        .status(409)
        .send({ error: 'You have already applied to this job' });
    }

    // Enforce the free-plan allowance server-side as well, so the UI gate
    // cannot be bypassed by calling the API directly. The UI checks first and
    // sends users to /checkout; this is the authoritative backstop.
    const user = await users.findOne(
      { _id: new ObjectId(applicantId) },
      { projection: { premium: 1 } }
    );
    if (user && !user.premium) {
      const used = await applications.countDocuments({ applicantId });
      if (used >= FREE_APPLICATION_LIMIT) {
        return res.status(402).send({
          error: `Free accounts can apply to ${FREE_APPLICATION_LIMIT} jobs. Upgrade to Hireloop Pro to keep applying.`,
          upgrade: true,
        });
      }
    }

    const application = {
      ...req.body,
      applicantId,
      email,
      appliedAt: req.body.appliedAt || new Date().toISOString(),
      status: req.body.status || 'applied',
      archived: false,
    };
    const result = await applications.insertOne(application);

    // Keep the recruiter jobs table's applicant count in sync. An invalid
    // jobId in the snapshot should not prevent the application itself.
    try {
      await jobs.updateOne(
        { _id: new ObjectId(jobId) },
        { $inc: { applicants: 1 } }
      );
    } catch {
      // ignore malformed job ids
    }

    res.status(201).send(result)
  } catch {
    res.status(400).send({ error: 'Could not create application' });
  }
});

// Archive / restore an application (seeker) or move it through the hiring
// pipeline (recruiter who owns the job, or an admin).
app.patch('/applications/:id', verifyToken, async (req, res) => {
  const updates = {};
  if (typeof req.body?.archived === 'boolean') {
    updates.archived = req.body.archived;
  }
  if (typeof req.body?.status === 'string') {
    updates.status = req.body.status;
  }

  if (!Object.keys(updates).length) {
    return res.status(400).send({ error: 'No supported fields to update' });
  }

  try {
    const query = { _id: new ObjectId(req.params.id) };
    const application = await applications.findOne(query);
    if (!application) {
      return res.status(404).send({ error: 'Application not found' });
    }

    const userId = String(req.user._id);
    const isAdmin = req.user.role === 'admin';
    const isApplicant =
      req.user.role === 'seeker' && application.applicantId === userId;

    let isJobOwner = false;
    if (req.user.role === 'recruiter' && application.jobId) {
      try {
        const job = await jobs.findOne(
          { _id: new ObjectId(String(application.jobId)) },
          { projection: { recruiterId: 1 } }
        );
        // Only the recruiter who posted the job may review its applicants.
        isJobOwner = Boolean(job) && job.recruiterId === userId;
      } catch {
        // malformed job id — not the owner
      }
    }

    if (!isAdmin && !isApplicant && !isJobOwner) {
      return sendForbidden(res);
    }

    const result = await applications.updateOne(query, { $set: updates });
    res.send(result)
  } catch {
    res.status(400).send({ error: 'Invalid application id' });
  }
});

// ---- Payments (Stripe Checkout verification) ----

// Called by the checkout success page. Re-reads the session from Stripe (never
// trusting the client's claim that it was paid), records it once, and flips
// the user's `premium` flag.
app.post('/payments/checkout-verify', async (req, res) => {
  const { sessionId } = req.body ?? {};

  if (!sessionId) {
    return res
      .status(400)
      .send({ success: false, message: 'Session ID is required' });
  }

  const stripe = getStripe();
  if (!stripe) {
    return res
      .status(503)
      .send({ success: false, message: 'Stripe is not configured' });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const {
      status,
      payment_status,
      customer_email,
      metadata,
      payment_intent,
    } = session;

    if (status !== 'complete' || payment_status !== 'paid') {
      return res
        .status(400)
        .send({ success: false, message: 'Payment verification failed' });
    }

    // Idempotent: refreshing the success page must not double-record or
    // double-upgrade. Re-assert premium in case the first update failed.
    const existingPayment = await payments.findOne({ sessionId });
    if (existingPayment) {
      if (existingPayment.userId) {
        try {
          await users.updateOne(
            { _id: new ObjectId(existingPayment.userId) },
            { $set: { premium: true } }
          );
        } catch {
          // stored id was malformed — nothing safe to update
        }
      }
      return res.send({ success: true, alreadyVerified: true, premium: true });
    }

    const userId = metadata?.userId ? String(metadata.userId) : '';
    if (!ObjectId.isValid(userId)) {
      return res
        .status(400)
        .send({ success: false, message: 'Payment is missing a valid user id' });
    }

    // When the caller identifies the user, it must match the session metadata.
    if (req.body.userId && String(req.body.userId) !== userId) {
      return res
        .status(403)
        .send({ success: false, message: 'Payment does not belong to this user' });
    }

    const payment = {
      sessionId,
      status,
      payment_status,
      customer_email: customer_email ?? null,
      userId,
      amount_total: session.amount_total ?? null,
      currency: session.currency ?? null,
      payment_date: new Date(),
      payment_intent,
    };
    const insertResult = await payments.insertOne(payment);

    const updateResult = await users.updateOne(
      { _id: new ObjectId(userId) },
      { $set: { premium: true } }
    );

    if (!updateResult.matchedCount) {
      return res.status(404).send({
        success: false,
        message: 'Paid, but the user account was not found',
        payment: insertResult,
      });
    }

    res.send({
      success: true,
      premium: true,
      payment: insertResult,
      updateResult,
    });
  } catch (err) {
    res.status(400).send({
      success: false,
      message: err instanceof Error ? err.message : 'Could not verify payment',
    });
  }
});



app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});               

export default app;