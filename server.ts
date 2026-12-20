import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { GoogleGenAI } from '@google/genai';

const PORT = Number(process.env.PORT) || 3000;
const SUPER_ADMIN_EMAIL = (process.env.SUPER_ADMIN_EMAIL || 'iamashish128@gmail.com').trim().toLowerCase();
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';

// Keep login sessions alive across restarts: use the env secret, else a secret saved next to the data.
function loadSessionSecret(): string {
  if (process.env.ADMIN_SESSION_SECRET) return process.env.ADMIN_SESSION_SECRET;
  const file = path.join(DATA_DIR, '.session-secret');
  try {
    if (fs.existsSync(file)) {
      const v = fs.readFileSync(file, 'utf8').trim();
      if (v.length >= 32) return v;
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const v = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, v, { mode: 0o600 });
    return v;
  } catch {
    console.warn('ADMIN_SESSION_SECRET not set and could not be saved; everyone is logged out on restart.');
    return crypto.randomBytes(32).toString('hex');
  }
}
const SESSION_SECRET = loadSessionSecret();
const DURS = [15, 30, 60, 120, 180, 240];

interface QuestionRecord {
  id: string;
  q: string;
  o: string[];
  a: number;
  imageUrl?: string;
  subject?: string;
  createdAt: number;
}

interface TestRecord {
  id: string;
  title: string;
  sub?: string;
  min: number;
  n: number;
  negMark?: number;
  published: boolean;
  qs: Array<{
    q: string;
    o: string[];
    a: number;
    imageUrl?: string;
  }>;
  createdAt: number;
}

interface StudentRecord {
  uid: string;
  sid: string;
  name: string;
  email: string;
  status: 'active' | 'suspended';
  createdAt: number;
  pinSalt?: string;
  pinHash?: string;
}

interface AttemptRecord {
  key: string;
  tid: string;
  sid: string;
  uid: string;
  name: string;
  start: number;
  end?: number;
  c: number;
  w: number;
  t: number;
  score: number;
  done: boolean;
  p: number[];
  n: number[];
}

interface WinnerRecord {
  tid: string;
  name: string;
  sid: string;
  c: number;
  score: number;
  ms: number;
}

interface AdminRecord {
  email: string;
  name: string;
  role: 'super' | 'admin';
  salt: string;
  passwordHash: string;
  createdAt: number;
}

interface AdminLogRecord {
  id: string;
  actorEmail: string;
  action: string;
  detail: string;
  createdAt: number;
}

interface StoreState {
  admins: AdminRecord[];
  students: Record<string, StudentRecord>;
  qs: QuestionRecord[];
  tests: TestRecord[];
  att: Record<string, AttemptRecord>;
  win: Record<string, WinnerRecord>;
  logs: AdminLogRecord[];
}

function createInitialStore(): StoreState {
  const seedQuestions: Array<[string, string, string, string, string, number]> = [
    ['12 × 15 = ?', '150', '160', '180', '170', 2],
    ['Square root of 169?', '11', '12', '13', '14', 2],
    ['15% of 200?', '20', '25', '30', '35', 2],
    ['Solve: 2x + 6 = 20, x = ?', '5', '6', '7', '8', 2],
    ['Next prime after 7?', '9', '11', '13', '10', 1],
    ['LCM of 4 and 6?', '10', '12', '24', '8', 1],
    ['(a+b)² = ?', 'a²+b²', 'a²+2ab+b²', 'a²−b²', '2a+2b', 1],
    ['Sum of angles in a triangle?', '90°', '180°', '270°', '360°', 1],
  ];
  const now = Date.now();
  const qs: QuestionRecord[] = seedQuestions.map((x, idx) => ({
    id: `q_seed_${idx + 1}`,
    q: x[0],
    o: x.slice(1, 5) as string[],
    a: x[5],
    subject: 'Maths',
    createdAt: now,
  }));

  return {
    admins: [],
    students: {},
    qs,
    tests: [
      {
        id: 't1',
        title: 'Algebra Warm-up',
        sub: 'Maths',
        min: 15,
        n: 5,
        negMark: 0,
        published: true,
        qs: qs.slice(0, 5).map(({ q, o, a }) => ({ q, o, a })),
        createdAt: now,
      },
    ],
    att: {},
    win: {},
    logs: [],
  };
}

function loadStoreFromDisk(): StoreState {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(STORE_PATH)) {
      const initial = createInitialStore();
      fs.writeFileSync(STORE_PATH, JSON.stringify(initial, null, 2), 'utf8');
      return initial;
    }
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    let parsed: Partial<StoreState>;
    try {
      parsed = JSON.parse(raw) as Partial<StoreState>;
    } catch (parseErr) {
      // Do not lose student data: keep a copy of the unreadable file before starting fresh.
      const backup = `${STORE_PATH}.corrupt-${Date.now()}`;
      fs.copyFileSync(STORE_PATH, backup);
      console.error(`store.json is unreadable, saved a copy to ${backup}`, parseErr);
      return createInitialStore();
    }
    const fallback = createInitialStore();
    return {
      admins: Array.isArray(parsed.admins) ? parsed.admins : [],
      students: parsed.students && typeof parsed.students === 'object' ? parsed.students : {},
      qs: Array.isArray(parsed.qs) ? parsed.qs : fallback.qs,
      tests: Array.isArray(parsed.tests) ? parsed.tests : fallback.tests,
      att: parsed.att && typeof parsed.att === 'object' ? parsed.att : {},
      win: parsed.win && typeof parsed.win === 'object' ? parsed.win : {},
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    };
  } catch {
    return createInitialStore();
  }
}

let store: StoreState = loadStoreFromDisk();
let writeChain: Promise<void> = Promise.resolve();

let persistTimer: NodeJS.Timeout | null = null;

// Write to disk right now (used for admin changes, which are rare and important).
function persistStore(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const snapshot = JSON.stringify(store);
  writeChain = writeChain.then(async () => {
    if (!fs.existsSync(DATA_DIR)) {
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
    }
    const tmpPath = `${STORE_PATH}.tmp`;
    await fs.promises.writeFile(tmpPath, snapshot, 'utf8');
    await fs.promises.rename(tmpPath, STORE_PATH);
  }).catch((err) => {
    console.error('Store persistence error:', err);
  });
  return writeChain;
}

// Student clicks come in very fast, so batch them: one disk write every 2 seconds at most.
function persistStoreSoon(): Promise<void> {
  if (!persistTimer) {
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistStore();
    }, 2000);
  }
  return Promise.resolve();
}

// Save anything still waiting when the server is stopped or restarted.
function flushStoreSync() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpPath = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store), 'utf8');
    fs.renameSync(tmpPath, STORE_PATH);
  } catch (err) {
    console.error('Final store save failed:', err);
  }
}
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    flushStoreSync();
    process.exit(0);
  });
}

function addAdminLog(actorEmail: string, action: string, detail: string) {
  store.logs.unshift({
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    actorEmail,
    action,
    detail: detail.slice(0, 240),
    createdAt: Date.now(),
  });
  if (store.logs.length > 200) {
    store.logs = store.logs.slice(0, 200);
  }
}

function hashPassword(password: string, salt?: string) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, s, 64).toString('hex');
  return { salt: s, hash };
}

function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const PIN_RE = /^\d{4,6}$/;
const STUDENT_TOKEN_TTL = 1000 * 60 * 60 * 24 * 30;

function hashPinAsync(pin: string, salt?: string): Promise<{ salt: string; hash: string }> {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(pin, s, 32, { N: 1024, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve({ salt: s, hash: key.toString('hex') });
    });
  });
}

async function verifyPinAsync(pin: string, salt: string, expectedHash: string): Promise<boolean> {
  const { hash } = await hashPinAsync(pin, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --- Login lockout (wrong password / PIN) ---
const LOCK_MS = 15 * 60 * 1000;
const failMap = new Map<string, { count: number; first: number; until: number }>();

function lockRemainingMs(key: string): number {
  const e = failMap.get(key);
  if (!e) return 0;
  return e.until > Date.now() ? e.until - Date.now() : 0;
}

function recordFail(key: string, max: number) {
  const now = Date.now();
  let e = failMap.get(key);
  if (!e || now - e.first > LOCK_MS) {
    e = { count: 0, first: now, until: 0 };
  }
  e.count += 1;
  if (e.count >= max) e.until = now + LOCK_MS;
  failMap.set(key, e);
}

function clearFails(key: string) {
  failMap.delete(key);
}

function lockMessage(ms: number): string {
  return `Too many wrong attempts. Try again in ${Math.max(1, Math.ceil(ms / 60000))} minute(s).`;
}

// --- Simple request limit (used for the AI explain feature) ---
const rateMap = new Map<string, { count: number; resetAt: number }>();

function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const e = rateMap.get(key);
  if (!e || e.resetAt < now) {
    rateMap.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  e.count += 1;
  return e.count > max;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of failMap) if (v.until < now && now - v.first > LOCK_MS) failMap.delete(k);
  for (const [k, v] of rateMap) if (v.resetAt < now) rateMap.delete(k);
}, 10 * 60 * 1000).unref();

function publicStudent(s: StudentRecord) {
  return { uid: s.uid, sid: s.sid, name: s.name, email: s.email, status: s.status, createdAt: s.createdAt };
}

interface TokenPayload {
  type: 'admin' | 'student';
  sub: string;
  sid?: string;
  role?: 'super' | 'admin';
  name: string;
  exp: number;
}

function signToken(payload: Omit<TokenPayload, 'exp'>, ttlMs = 1000 * 60 * 60 * 24 * 7): string {
  const full: TokenPayload = { ...payload, exp: Date.now() + ttlMs };
  const body = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token: string): TokenPayload | null {
  try {
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function extractBearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return null;
  return h.slice(7).trim();
}

interface AuthedAdminRequest extends Request {
  admin?: { email: string; name: string; role: 'super' | 'admin' };
}

function requireAdmin(req: AuthedAdminRequest, res: Response, next: NextFunction) {
  const token = extractBearer(req);
  if (!token) return res.status(401).json({ error: 'Authentication required.' });
  const payload = verifyToken(token);
  if (!payload || payload.type !== 'admin') {
    return res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
  }
  const admin = store.admins.find((a) => a.email === payload.sub);
  if (!admin) return res.status(403).json({ error: 'Admin access revoked or account not found.' });
  req.admin = { email: admin.email, name: admin.name, role: admin.role };
  next();
}

interface AuthedStudentRequest extends Request {
  student?: StudentRecord;
}

function requireStudent(req: AuthedStudentRequest, res: Response, next: NextFunction) {
  const token = extractBearer(req);
  if (!token) return res.status(401).json({ error: 'Please log in first.' });
  const payload = verifyToken(token);
  if (!payload || payload.type !== 'student' || !payload.sid) {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
  const student = store.students[payload.sid];
  if (!student || student.uid !== payload.sub) {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
  if (student.status === 'suspended') {
    return res.status(403).json({ error: 'Student account is suspended.' });
  }
  req.student = student;
  next();
}

function requireSuperAdmin(req: AuthedAdminRequest, res: Response, next: NextFunction) {
  requireAdmin(req, res, () => {
    if (!req.admin || req.admin.role !== 'super' || req.admin.email !== SUPER_ADMIN_EMAIL) {
      return res.status(403).json({ error: 'Only the designated Super Admin can perform this action.' });
    }
    next();
  });
}

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function closestDuration(minutes: number): number {
  const m = Math.max(15, Math.min(240, Number.isFinite(minutes) ? minutes : 15));
  return DURS.reduce((prev, curr) => (Math.abs(curr - m) < Math.abs(prev - m) ? curr : prev));
}

function sanitizeQuestionInput(z: unknown) {
  if (!z || typeof z !== 'object') return null;
  const obj = z as Record<string, unknown>;
  const q = typeof obj.q === 'string' ? obj.q.trim() : '';
  const o = Array.isArray(obj.o)
    ? obj.o.map((v) => String(v ?? '').trim()).filter(Boolean).slice(0, 8)
    : [];
  const aRaw = Number(obj.a);
  const a = Number.isInteger(aRaw) && aRaw >= 0 && aRaw < o.length ? aRaw : -1;
  const imageUrl =
    typeof obj.imageUrl === 'string' && obj.imageUrl.startsWith('data:image/')
      ? obj.imageUrl.slice(0, 2_000_000)
      : undefined;
  if (!q || o.length < 2) return null;
  return { q: q.slice(0, 2000), o, a, ...(imageUrl ? { imageUrl } : {}) };
}

function recomputeAttemptScore(test: TestRecord, attempt: AttemptRecord) {
  let c = 0;
  let w = 0;
  let t = 0;
  const qs = test.qs.slice(0, test.n);
  for (let i = 0; i < qs.length; i++) {
    const p = attempt.p[i] ?? -1;
    if (p < 0) continue;
    t++;
    if (qs[i].a < 0) continue;
    if (p === qs[i].a) c++;
    else w++;
  }
  const neg = typeof test.negMark === 'number' && test.negMark > 0 ? test.negMark : 0;
  const score = Number((c - w * neg).toFixed(2));
  attempt.c = c;
  attempt.w = w;
  attempt.t = t;
  attempt.score = score;
}

function rankTestAttempts(tid: string): AttemptRecord[] {
  return Object.values(store.att)
    .filter((a) => a.tid === tid)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.c !== a.c) return b.c - a.c;
      return (a.end || Date.now()) - a.start - ((b.end || Date.now()) - b.start);
    });
}

function syncWinnerForTest(tid: string) {
  const finished = rankTestAttempts(tid).filter((a) => a.done);
  if (!finished.length) {
    delete store.win[tid];
    return;
  }
  const top = finished[0];
  const ms = (top.end || Date.now()) - top.start;
  store.win[tid] = {
    tid,
    name: top.name,
    sid: top.sid,
    c: top.c,
    score: top.score,
    ms,
  };
}

function buildAiContext(): string {
  let out = '';
  store.tests.forEach((x) => {
    const at = Object.values(store.att).filter((a) => a.tid === x.id);
    out += `\n\nTEST "${x.title}" (${x.published ? 'published' : 'unpublished'}) | ${x.min} min | ${x.n} questions | negMark ${x.negMark || 0} | ${at.length} students`;
    x.qs.slice(0, x.n).forEach((q, i) => {
      let c = 0;
      let w = 0;
      at.forEach((a) => {
        const p = a.p ? a.p[i] : -1;
        if (p >= 0) {
          if (p === q.a) c++;
          else w++;
        }
      });
      out += `\nQ${i + 1}. ${q.q} | ${q.o.map((v, j) => 'ABCDEFGH'[j] + ') ' + v).join(' ; ')} | stored answer: ${q.a >= 0 ? 'ABCDEFGH'[q.a] : 'not set'} | students right ${c}, wrong ${w}`;
    });
    rankTestAttempts(x.id).forEach((a, i) => {
      out += `\nRank ${i + 1}: ${a.name} (ID ${a.sid}) score ${a.score}, right ${a.c}, wrong ${a.w}, attempted ${a.t}, ${a.done ? 'finished' : 'in progress'}`;
    });
  });
  return out.slice(0, 120000) || '\n(no tests yet)';
}

async function verifyMcqAnswers(
  ai: GoogleGenAI,
  qs: Array<{ q: string; o: string[]; a: number }>
): Promise<number[] | null> {
  try {
    const interaction = await ai.interactions.create({
      model: GEMINI_MODEL,
      input:
        'Solve each multiple-choice question independently and very carefully. Return ONLY JSON: {"answers":[index,...]} with the 0-based index of the correct option for each question, in order.\n' +
        JSON.stringify(qs.map((z) => ({ q: z.q, o: z.o }))),
      generation_config: { thinking_level: 'high' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            answers: {
              type: 'array',
              items: { type: 'integer' },
            },
          },
          required: ['answers'],
        },
      },
      store: false,
    });
    const parsed = JSON.parse(interaction.output_text || '{}') as { answers?: unknown[] };
    return Array.isArray(parsed.answers)
      ? parsed.answers.map((v) => (typeof v === 'number' ? v : -1))
      : null;
  } catch {
    return null;
  }
}

const ADMIN_ASSISTANT_RULES =
  'You are the private AI assistant of the admins of "Think Extraordinary", a mock-test app for students. Only admins and the super admin talk to you; students never do. You know everything in the data below (tests, every question with options and stored correct answer, every student attempt, ranking, per-question right/wrong counts) and you also know all school and competitive-exam subjects, especially Maths and English. The admin may attach photos or PDF pages (questions, answer keys, student sheets): read them carefully. Reply in the language the admin writes (Hindi, Hinglish or English), short and clear. You can analyse results, rank students, find weak or wrong questions, solve and explain any question, double-check stored answers (say clearly if one looks wrong), and suggest new questions. App knowledge: Image Mock tab = upload images and AI builds a mock from all questions in them; Tests tab > Answers = fix a correct option; Dashboard = live table of all students; a student gets 2 clicks per question (one change), and right or wrong shows only after the test. You CAN create mocks: when the admin asks for a mock test, quiz or questions on any topic (for example average, percentage, algebra, grammar, reasoning), immediately call the create_mock tool and do not ask for confirmation. If the number of questions is not given use 10, and if the time is not given use about 1.5 minutes per question. Questions in English unless the admin asks otherwise, 4 options each, exactly one correct, mixed easy to hard, no duplicates, no questions that need a figure. Solve every question carefully and double check each answer index before calling the tool. After the tool returns, reply in 2 short lines: title, number of questions, time, and that students can see it now. If the create_mock result lists verifier_disagrees_on_questions, re-solve those questions yourself: if your stored answer was wrong fix it with set_answer, otherwise tell the admin to double check those question numbers. You can also use set_answer, add_questions, edit_question, remove_question, update_test (rename or change time), reset_attempt (let one student retake) and rename_student. delete_test is destructive: first ask the admin to confirm in plain words and call it with confirmed true only after a clear yes. For analysis use the data below: find weak topics from the questions most students got wrong, rank students, compare tests, explain a students strengths and weaknesses, and when asked build a revision mock from the weakest questions (write fresh similar questions, do not copy). Follow instructions about difficulty, topic mix, exam style (SSC, bank, railway, school) and number of questions. For anything else you cannot change, tell the admin which button to use. If something is not in the data, say so instead of guessing.\n\nCURRENT DATA:';

const IMAGE_EXTRACT_PROMPT =
  'You are reading a photo or scan of a test paper (Maths, English or any subject). Find EVERY question in the image (there may be 1 to 30). For each give: "q" = the full question text in plain text (for maths: fractions as a/b, powers like x², roots like √; if the question depends on a figure, describe the figure in one short sentence inside q), "o" = the answer options as an array of option texts WITHOUT the A/B/C/D labels (if a question has no options, make 4 sensible options with exactly one correct), "a" = the 0-based index of the correct option. If the image shows the answer key or marks the answer use it, otherwise solve the question carefully yourself. Keep the original language (Hindi/English). Also give a short mock name (max 4 words) and the subject. Return ONLY JSON: {"title":"...","subject":"Maths or English or Reasoning or GK or Other","questions":[{"q":"...","o":["...","...","...","..."],"a":0}]}';

function findTestByTitle(title: string): TestRecord {
  const k = String(title || '').trim().toLowerCase();
  const exact = store.tests.find((z) => z.title.toLowerCase() === k);
  if (exact) return exact;
  const partial = store.tests.find((z) => z.title.toLowerCase().includes(k));
  if (partial) return partial;
  throw new Error('Test not found');
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '25mb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  // --- Auth & Admin Management ---
  app.get('/api/auth/status', (_req, res) => {
    res.json({
      hasSuperAdmin: store.admins.some((a) => a.role === 'super'),
      superAdminEmail: SUPER_ADMIN_EMAIL,
    });
  });

  app.post('/api/auth/claim', async (req, res) => {
    if (store.admins.some((a) => a.role === 'super')) {
      return res.status(409).json({ error: 'Super Admin has already been provisioned.' });
    }
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 50) : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!name || !email || password.length < 6) {
      return res.status(400).json({ error: 'Name, email, and a 6+ character password are required.' });
    }
    if (email !== SUPER_ADMIN_EMAIL) {
      return res.status(403).json({
        error: `Only the designated Super Admin email (${SUPER_ADMIN_EMAIL}) can be claimed as Super Admin.`,
      });
    }

    const { salt, hash } = hashPassword(password);
    const admin: AdminRecord = {
      email,
      name,
      role: 'super',
      salt,
      passwordHash: hash,
      createdAt: Date.now(),
    };
    store.admins.push(admin);
    addAdminLog(email, 'SUPER_ADMIN_CLAIMED', `Super Admin ${name} (${email}) provisioned.`);
    await persistStore();

    const token = signToken({ type: 'admin', sub: email, role: 'super', name });
    res.json({ token, admin: { email, name, role: 'super' } });
  });

  app.post('/api/auth/login', (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    const ipKey = `adm-ip:${req.ip}`;
    const mailKey = `adm:${email}`;
    const locked = Math.max(lockRemainingMs(mailKey), lockRemainingMs(ipKey));
    if (locked > 0) return res.status(429).json({ error: lockMessage(locked) });

    const admin = store.admins.find((a) => a.email === email);
    if (!admin || !verifyPassword(password, admin.salt, admin.passwordHash)) {
      recordFail(mailKey, 5);
      recordFail(ipKey, 30);
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    clearFails(mailKey);
    const token = signToken({ type: 'admin', sub: admin.email, role: admin.role, name: admin.name });
    res.json({ token, admin: { email: admin.email, name: admin.name, role: admin.role } });
  });

  app.get('/api/auth/me', requireAdmin, (req: AuthedAdminRequest, res) => {
    res.json({ admin: req.admin });
  });

  app.get('/api/admins', requireAdmin, (_req, res) => {
    res.json({
      admins: store.admins.map(({ email, name, role, createdAt }) => ({
        email,
        name,
        role,
        createdAt,
      })),
    });
  });

  app.post('/api/admins', requireSuperAdmin, async (req: AuthedAdminRequest, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 50) : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 6) {
      return res.status(400).json({ error: 'Valid name, email, and 6+ character password are required.' });
    }
    if (store.admins.some((a) => a.email === email)) {
      return res.status(409).json({ error: 'An admin with this email already exists.' });
    }

    const { salt, hash } = hashPassword(password);
    store.admins.push({
      email,
      name,
      role: 'admin',
      salt,
      passwordHash: hash,
      createdAt: Date.now(),
    });
    addAdminLog(req.admin!.email, 'ADD_ADMIN', `Added admin ${email}`);
    await persistStore();

    res.json({
      admins: store.admins.map(({ email: e, name: n, role, createdAt }) => ({
        email: e,
        name: n,
        role,
        createdAt,
      })),
    });
  });

  app.delete('/api/admins/:email', requireSuperAdmin, async (req: AuthedAdminRequest, res) => {
    const targetEmail = String(req.params.email || '').trim().toLowerCase();
    if (targetEmail === SUPER_ADMIN_EMAIL) {
      return res.status(403).json({ error: 'Super Admin cannot be modified or removed.' });
    }
    const idx = store.admins.findIndex((a) => a.email === targetEmail);
    if (idx < 0) return res.status(404).json({ error: 'Admin not found.' });
    if (store.admins[idx].role === 'super') {
      return res.status(403).json({ error: 'Super Admin cannot be removed.' });
    }
    store.admins.splice(idx, 1);
    addAdminLog(req.admin!.email, 'REMOVE_ADMIN', `Removed admin ${targetEmail}`);
    await persistStore();
    res.json({
      admins: store.admins.map(({ email: e, name: n, role, createdAt }) => ({
        email: e,
        name: n,
        role,
        createdAt,
      })),
    });
  });

  // --- Student Endpoints ---
  app.post('/api/students/register', async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 30) : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 120) : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!name) return res.status(400).json({ error: 'Student name is required.' });
    if (!PIN_RE.test(pin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits.' });

    if (email && Object.values(store.students).some((s) => s.email && s.email === email)) {
      return res.status(409).json({
        error: 'An account with this email already exists. Please log in, or ask your admin to reset the PIN.',
      });
    }

    const { salt, hash } = await hashPinAsync(pin);

    let sid = '';
    for (let k = 0; k < 100; k++) {
      const candidate = String(1000 + Math.floor(Math.random() * 9000));
      if (!store.students[candidate]) {
        sid = candidate;
        break;
      }
    }
    if (!sid) {
      for (let k = 0; k < 100; k++) {
        const candidate = String(10000 + Math.floor(Math.random() * 89999));
        if (!store.students[candidate]) {
          sid = candidate;
          break;
        }
      }
    }
    if (!sid) return res.status(503).json({ error: 'Could not create an ID. Please try again.' });

    const student: StudentRecord = {
      uid: `stu_${crypto.randomUUID()}`,
      sid,
      name,
      email,
      status: 'active',
      createdAt: Date.now(),
      pinSalt: salt,
      pinHash: hash,
    };
    store.students[sid] = student;
    await persistStore();

    const token = signToken({ type: 'student', sub: student.uid, sid, name: student.name }, STUDENT_TOKEN_TTL);
    res.json({ student: publicStudent(student), token });
  });

  app.post('/api/students/login', async (req, res) => {
    const sid = typeof req.body?.sid === 'string' ? req.body.sid.replace('#', '').trim() : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!sid || !pin) return res.status(400).json({ error: 'Student ID and PIN are required.' });

    const sidKey = `stu:${sid}`;
    const ipKey = `stu-ip:${req.ip}`;
    const locked = Math.max(lockRemainingMs(sidKey), lockRemainingMs(ipKey));
    if (locked > 0) return res.status(429).json({ error: lockMessage(locked) });

    const student = store.students[sid];
    if (!student) {
      recordFail(ipKey, 100);
      return res.status(401).json({ error: 'Wrong ID or PIN.' });
    }
    if (student.status === 'suspended') {
      return res.status(403).json({ error: 'This student account is suspended.' });
    }
    if (!student.pinHash || !student.pinSalt) {
      // Old account made before PINs existed: the student must create a PIN first.
      return res.json({ needsPin: true, sid });
    }
    const ok = await verifyPinAsync(pin, student.pinSalt, student.pinHash);
    if (!ok) {
      recordFail(sidKey, 5);
      recordFail(ipKey, 100);
      return res.status(401).json({ error: 'Wrong ID or PIN.' });
    }
    clearFails(sidKey);
    const token = signToken({ type: 'student', sub: student.uid, sid, name: student.name }, STUDENT_TOKEN_TTL);
    res.json({ student: publicStudent(student), token });
  });

  // For accounts created before PINs existed: prove the registered name, then choose a PIN.
  app.post('/api/students/set-pin', async (req, res) => {
    const sid = typeof req.body?.sid === 'string' ? req.body.sid.replace('#', '').trim() : '';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().toLowerCase() : '';
    const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
    if (!sid || !name) return res.status(400).json({ error: 'Student ID and name are required.' });
    if (!PIN_RE.test(pin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits.' });

    const sidKey = `stu:${sid}`;
    const ipKey = `stu-ip:${req.ip}`;
    const locked = Math.max(lockRemainingMs(sidKey), lockRemainingMs(ipKey));
    if (locked > 0) return res.status(429).json({ error: lockMessage(locked) });

    const student = store.students[sid];
    if (!student || student.pinHash || student.status === 'suspended' || student.name.trim().toLowerCase() !== name) {
      recordFail(sidKey, 5);
      recordFail(ipKey, 100);
      return res.status(401).json({ error: 'Could not verify. Check your ID and name, or ask your admin.' });
    }
    const { salt, hash } = await hashPinAsync(pin);
    if (student.pinHash) return res.status(409).json({ error: 'PIN already set. Please log in.' });
    student.pinSalt = salt;
    student.pinHash = hash;
    clearFails(sidKey);
    await persistStore();
    const token = signToken({ type: 'student', sub: student.uid, sid, name: student.name }, STUDENT_TOKEN_TTL);
    res.json({ student: publicStudent(student), token });
  });

  app.get('/api/students/me', requireStudent, (req: AuthedStudentRequest, res) => {
    const student = req.student!;
    const myAttempts = Object.values(store.att)
      .filter((a) => a.sid === student.sid)
      .map((a) => ({
        tid: a.tid,
        sid: a.sid,
        start: a.start,
        end: a.end,
        c: a.c,
        w: a.w,
        t: a.t,
        score: a.score,
        done: a.done,
      }));
    res.json({ student: publicStudent(student), attempts: myAttempts });
  });

  app.get('/api/tests', (req, res) => {
    const tok = extractBearer(req);
    const payload = tok ? verifyToken(tok) : null;
    const sid = payload && payload.type === 'student' && payload.sid ? payload.sid : '';
    const publishedTests = store.tests
      .filter((t) => t.published !== false)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((x) => {
        const attempt = sid ? store.att[`${x.id}_${sid}`] : undefined;
        return {
          id: x.id,
          title: x.title,
          sub: x.sub || '',
          min: x.min,
          n: x.n,
          negMark: x.negMark || 0,
          published: x.published !== false,
          attempt: attempt
            ? {
                tid: attempt.tid,
                sid: attempt.sid,
                start: attempt.start,
                end: attempt.end,
                c: attempt.c,
                w: attempt.w,
                t: attempt.t,
                score: attempt.score,
                done: attempt.done,
              }
            : null,
        };
      });
    res.json({ tests: publishedTests });
  });

  app.post('/api/attempts/start', requireStudent, async (req: AuthedStudentRequest, res) => {
    const tid = typeof req.body?.tid === 'string' ? req.body.tid.trim() : '';
    const sid = req.student!.sid;

    const test = store.tests.find((t) => t.id === tid && t.published !== false);
    if (!test) return res.status(404).json({ error: 'Test not found or unpublished.' });

    const student = req.student!;
    if (!student) return res.status(404).json({ error: 'Student not registered.' });
    if (student.status === 'suspended') {
      return res.status(403).json({ error: 'Student account is suspended.' });
    }

    const key = `${tid}_${sid}`;
    let att = store.att[key];
    const qSlice = test.qs.slice(0, test.n);
    if (!att) {
      att = {
        key,
        tid,
        sid,
        uid: student.uid,
        name: student.name,
        start: Date.now(),
        c: 0,
        w: 0,
        t: 0,
        score: 0,
        done: false,
        p: Array(qSlice.length).fill(-1),
        n: Array(qSlice.length).fill(0),
      };
      store.att[key] = att;
      await persistStoreSoon();
    } else if (att.p.length !== qSlice.length && !att.done) {
      att.p = Array(qSlice.length).fill(-1);
      att.n = Array(qSlice.length).fill(0);
      await persistStoreSoon();
    }

    res.json({
      test: {
        id: test.id,
        title: test.title,
        sub: test.sub || '',
        min: test.min,
        n: qSlice.length,
        negMark: test.negMark || 0,
      },
      questions: qSlice.map((q) => ({
        q: q.q,
        o: q.o,
        imageUrl: q.imageUrl,
        ...(att.done ? { a: q.a } : {}),
      })),
      attempt: att,
      winner: store.win[tid] || null,
    });
  });

  app.post('/api/attempts/pick', requireStudent, async (req: AuthedStudentRequest, res) => {
    const tid = typeof req.body?.tid === 'string' ? req.body.tid.trim() : '';
    const sid = req.student!.sid;
    const qIndex = Number(req.body?.qIndex);
    const optionIndex = Number(req.body?.optionIndex);

    const test = store.tests.find((t) => t.id === tid);
    const att = store.att[`${tid}_${sid}`];
    if (!test || !att) return res.status(404).json({ error: 'Attempt not found.' });
    if (att.done) return res.status(409).json({ error: 'Test already submitted.' });
    if (Date.now() > att.start + test.min * 60000 + 5000) {
      att.done = true;
      att.end = att.start + test.min * 60000;
      recomputeAttemptScore(test, att);
      syncWinnerForTest(tid);
      await persistStoreSoon();
      return res.json({ attempt: att, timedOut: true });
    }
    if (!Number.isInteger(qIndex) || qIndex < 0 || qIndex >= att.p.length) {
      return res.status(400).json({ error: 'Invalid question index.' });
    }
    const qObj = test.qs[qIndex];
    if (!qObj || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= qObj.o.length) {
      return res.status(400).json({ error: 'Invalid option index.' });
    }
    if ((att.n[qIndex] || 0) >= 2 || att.p[qIndex] === optionIndex) {
      return res.json({ attempt: att });
    }

    att.p[qIndex] = optionIndex;
    att.n[qIndex] = (att.n[qIndex] || 0) + 1;
    recomputeAttemptScore(test, att);
    await persistStoreSoon();
    res.json({ attempt: att });
  });

  app.post('/api/attempts/finish', requireStudent, async (req: AuthedStudentRequest, res) => {
    const tid = typeof req.body?.tid === 'string' ? req.body.tid.trim() : '';
    const sid = req.student!.sid;
    const test = store.tests.find((t) => t.id === tid);
    const att = store.att[`${tid}_${sid}`];
    if (!test || !att) return res.status(404).json({ error: 'Attempt not found.' });

    if (!att.done) {
      att.done = true;
      att.end = Math.min(Date.now(), att.start + test.min * 60000);
      recomputeAttemptScore(test, att);
      syncWinnerForTest(tid);
      await persistStoreSoon();
    }

    const ranking = rankTestAttempts(tid)
      .filter((a) => a.done)
      .map((a, idx) => ({
        rank: idx + 1,
        sid: a.sid,
        name: a.name,
        c: a.c,
        w: a.w,
        t: a.t,
        score: a.score,
        ms: (a.end || Date.now()) - a.start,
      }));

    const myRank = ranking.find((r) => r.sid === sid)?.rank || null;

    res.json({
      attempt: att,
      questions: test.qs.slice(0, test.n),
      winner: store.win[tid] || null,
      myRank,
      totalFinished: ranking.length,
      leaderboard: ranking.slice(0, 20),
    });
  });

  // --- Admin Data Endpoints ---
  app.get('/api/admin/overview', requireAdmin, (_req, res) => {
    const studentsList = Object.values(store.students).sort((a, b) => b.createdAt - a.createdAt);
    const attemptsList = Object.values(store.att);
    const now = Date.now();
    const activeLive = attemptsList.filter((a) => {
      const test = store.tests.find((t) => t.id === a.tid);
      return test && !a.done && now < a.start + test.min * 60000;
    }).length;
    const recentSubmissions = attemptsList
      .filter((a) => a.done)
      .sort((a, b) => (b.end || 0) - (a.end || 0))
      .slice(0, 10)
      .map((a) => {
        const test = store.tests.find((t) => t.id === a.tid);
        return {
          tid: a.tid,
          testTitle: test?.title || a.tid,
          sid: a.sid,
          name: a.name,
          c: a.c,
          w: a.w,
          score: a.score,
          end: a.end || a.start,
        };
      });

    res.json({
      stats: {
        totalStudents: studentsList.length,
        activeStudents: studentsList.filter((s) => s.status === 'active').length,
        liveNow: activeLive,
        totalTests: store.tests.length,
        totalAttempts: attemptsList.length,
        totalQuestions: store.qs.length,
      },
      recentRegistrations: studentsList.slice(0, 10).map(publicStudent),
      recentSubmissions,
      logs: store.logs.slice(0, 20),
    });
  });

  app.get('/api/admin/tests', requireAdmin, (_req, res) => {
    res.json({
      tests: store.tests.slice().sort((a, b) => b.createdAt - a.createdAt),
    });
  });

  app.post('/api/admin/tests', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 60) : '';
    const sub = typeof req.body?.sub === 'string' ? req.body.sub.trim().slice(0, 30) : '';
    const min = closestDuration(Number(req.body?.min || 15));
    const negMark = Math.max(0, Math.min(2, Number(req.body?.negMark || 0)));
    const count = Math.max(4, Math.min(200, Number(req.body?.n || 5)));

    if (!title) return res.status(400).json({ error: 'Test title is required.' });

    let qs = Array.isArray(req.body?.qs)
      ? (req.body.qs as unknown[])
          .map(sanitizeQuestionInput)
          .filter((x): x is NonNullable<ReturnType<typeof sanitizeQuestionInput>> => Boolean(x))
      : [];

    if (!qs.length) {
      if (store.qs.length < 4) {
        return res.status(400).json({ error: 'Add at least 4 questions to the bank first.' });
      }
      const shuffled = store.qs
        .map((v) => ({ r: Math.random(), v }))
        .sort((a, b) => a.r - b.r)
        .map((x) => x.v);
      qs = shuffled.slice(0, count).map(({ q, o, a, imageUrl }) => ({ q, o, a, ...(imageUrl ? { imageUrl } : {}) }));
    }

    const newTest: TestRecord = {
      id: `t${Date.now()}`,
      title,
      sub,
      min,
      n: qs.length,
      negMark,
      published: req.body?.published !== false,
      qs,
      createdAt: Date.now(),
    };
    store.tests.push(newTest);
    addAdminLog(req.admin!.email, 'CREATE_TEST', `Created "${title}" (${newTest.n} Q, ${min} min)`);
    await persistStore();
    res.json({ test: newTest });
  });

  app.patch('/api/admin/tests/:id', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const test = store.tests.find((t) => t.id === req.params.id);
    if (!test) return res.status(404).json({ error: 'Test not found.' });

    if (typeof req.body?.title === 'string' && req.body.title.trim()) {
      test.title = req.body.title.trim().slice(0, 60);
    }
    if (typeof req.body?.sub === 'string') {
      test.sub = req.body.sub.trim().slice(0, 30);
    }
    if (req.body?.min !== undefined) {
      test.min = closestDuration(Number(req.body.min));
    }
    if (req.body?.negMark !== undefined) {
      test.negMark = Math.max(0, Math.min(2, Number(req.body.negMark) || 0));
    }
    if (typeof req.body?.published === 'boolean') {
      test.published = req.body.published;
    }
    if (Array.isArray(req.body?.qs)) {
      const cleaned = (req.body.qs as unknown[])
        .map(sanitizeQuestionInput)
        .filter((x): x is NonNullable<ReturnType<typeof sanitizeQuestionInput>> => Boolean(x));
      if (cleaned.length) {
        test.qs = cleaned;
        test.n = cleaned.length;
      }
    }
    if (Number.isInteger(req.body?.qIndex) && Number.isInteger(req.body?.answerIndex)) {
      const q = test.qs[req.body.qIndex];
      if (q && req.body.answerIndex >= -1 && req.body.answerIndex < q.o.length) {
        q.a = req.body.answerIndex;
      }
    }

    // Recalculate scores if answer key or negative marking changed
    Object.values(store.att)
      .filter((a) => a.tid === test.id)
      .forEach((a) => recomputeAttemptScore(test, a));
    syncWinnerForTest(test.id);
    addAdminLog(req.admin!.email, 'UPDATE_TEST', `Updated test "${test.title}"`);
    await persistStore();
    res.json({ test });
  });

  app.delete('/api/admin/tests/:id', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const idx = store.tests.findIndex((t) => t.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: 'Test not found.' });
    const [removed] = store.tests.splice(idx, 1);
    delete store.win[removed.id];
    Object.keys(store.att).forEach((k) => {
      if (store.att[k].tid === removed.id) delete store.att[k];
    });
    addAdminLog(req.admin!.email, 'DELETE_TEST', `Deleted test "${removed.title}"`);
    await persistStore();
    res.json({ ok: true });
  });

  app.get('/api/admin/tests/:id/attempts', requireAdmin, (req, res) => {
    const test = store.tests.find((t) => t.id === req.params.id);
    if (!test) return res.status(404).json({ error: 'Test not found.' });

    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.max(1, Math.min(100, Number(req.query.limit || 50)));
    const allRanked = rankTestAttempts(test.id);
    const total = allRanked.length;
    const liveCount = allRanked.filter((a) => !a.done && Date.now() < a.start + test.min * 60000).length;
    const offset = (page - 1) * limit;
    const items = allRanked.slice(offset, offset + limit).map((a, idx) => ({
      ...a,
      rank: offset + idx + 1,
      live: !a.done && Date.now() < a.start + test.min * 60000,
    }));

    syncWinnerForTest(test.id);
    res.json({
      test: { id: test.id, title: test.title, min: test.min, n: test.n, negMark: test.negMark || 0 },
      total,
      liveCount,
      page,
      limit,
      attempts: items,
    });
  });

  app.get('/api/admin/tests/:id/export-csv', requireAdmin, (req, res) => {
    const test = store.tests.find((t) => t.id === req.params.id);
    if (!test) return res.status(404).json({ error: 'Test not found.' });

    const q = (v: unknown) => {
      let s = String(v ?? '');
      if (/^[=+\-@]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const fmt = (ms: number) => Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0');
    const rows = [
      ['Rank', 'Name', 'ID', 'Score', 'Right', 'Wrong', 'Attempted', 'Left', 'Time', 'Status'].map(q).join(','),
    ];
    rankTestAttempts(test.id).forEach((a, i) => {
      rows.push(
        [
          i + 1,
          a.name,
          a.sid,
          a.score,
          a.c,
          a.w,
          a.t,
          test.n - a.t,
          fmt((a.end || Date.now()) - a.start),
          a.done ? 'Finished' : 'In progress',
        ]
          .map(q)
          .join(',')
      );
    });

    const filename = `${test.title.replace(/[^\w-]+/g, '_')}_results.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\ufeff' + rows.join('\r\n'));
  });

  app.patch('/api/admin/students/:sid', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const sid = String(req.params.sid || '').replace('#', '').trim();
    const newName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 30) : '';
    const newStatus = req.body?.status === 'active' || req.body?.status === 'suspended' ? req.body.status : undefined;
    const resetPin = req.body?.resetPin === true;
    const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
    if (newPin && !PIN_RE.test(newPin)) return res.status(400).json({ error: 'PIN must be 4 to 6 digits.' });

    const student = store.students[sid];
    if (!student && !Object.values(store.att).some((a) => a.sid === sid)) {
      return res.status(404).json({ error: 'Student not found.' });
    }
    if (student) {
      if (newName) student.name = newName;
      if (newStatus) student.status = newStatus;
      if (newPin) {
        const h = await hashPinAsync(newPin);
        student.pinSalt = h.salt;
        student.pinHash = h.hash;
        clearFails(`stu:${sid}`);
      } else if (resetPin) {
        delete student.pinSalt;
        delete student.pinHash;
        clearFails(`stu:${sid}`);
      }
    }
    if (newName) {
      Object.values(store.att)
        .filter((a) => a.sid === sid)
        .forEach((a) => {
          a.name = newName;
        });
      Object.keys(store.win).forEach((tid) => syncWinnerForTest(tid));
    }
    addAdminLog(req.admin!.email, 'UPDATE_STUDENT', `Updated student #${sid}${newPin || resetPin ? ' (PIN reset)' : ''}`);
    await persistStore();
    res.json({ ok: true });
  });

  app.delete('/api/admin/attempts/:tid/:sid', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const key = `${req.params.tid}_${String(req.params.sid || '').replace('#', '')}`;
    if (!store.att[key]) return res.status(404).json({ error: 'Attempt not found.' });
    delete store.att[key];
    syncWinnerForTest(req.params.tid);
    addAdminLog(req.admin!.email, 'DELETE_ATTEMPT', `Reset attempt ${key}`);
    await persistStore();
    res.json({ ok: true });
  });

  app.get('/api/admin/questions', requireAdmin, (req, res) => {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.max(1, Math.min(100, Number(req.query.limit || 25)));
    const search = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const filtered = search
      ? store.qs.filter((x) => x.q.toLowerCase().includes(search) || (x.subject || '').toLowerCase().includes(search))
      : store.qs;
    const offset = (page - 1) * limit;
    res.json({
      total: filtered.length,
      page,
      limit,
      questions: filtered.slice().reverse().slice(offset, offset + limit),
    });
  });

  app.post('/api/admin/questions', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const clean = sanitizeQuestionInput(req.body);
    if (!clean || clean.a < 0) {
      return res.status(400).json({ error: 'Question, 4 options, and correct option are required.' });
    }
    const qRec: QuestionRecord = {
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ...clean,
      subject: typeof req.body?.subject === 'string' ? req.body.subject.trim().slice(0, 30) : 'General',
      createdAt: Date.now(),
    };
    store.qs.push(qRec);
    addAdminLog(req.admin!.email, 'ADD_QUESTION', `Added question to bank (${store.qs.length} total)`);
    await persistStore();
    res.json({ question: qRec, total: store.qs.length });
  });

  app.post('/api/admin/questions/import', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const items = Array.isArray(req.body?.questions) ? req.body.questions : [];
    let added = 0;
    for (const item of items.slice(0, 300)) {
      const clean = sanitizeQuestionInput(item);
      if (clean && clean.a >= 0) {
        store.qs.push({
          id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          ...clean,
          createdAt: Date.now(),
        });
        added++;
      }
    }
    if (added > 0) {
      addAdminLog(req.admin!.email, 'IMPORT_QUESTIONS', `Imported ${added} questions`);
      await persistStore();
    }
    res.json({ added, total: store.qs.length });
  });

  app.delete('/api/admin/questions/:id', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const idx = store.qs.findIndex((q) => q.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: 'Question not found.' });
    store.qs.splice(idx, 1);
    await persistStore();
    res.json({ ok: true, total: store.qs.length });
  });

  // --- Server-Side Gemini AI Endpoints ---
  app.post('/api/gemini/explain', requireStudent, async (req: AuthedStudentRequest, res) => {
    if (rateLimited(`explain:${req.student!.sid}`, 30, 60 * 60 * 1000) || rateLimited('explain:all', 3000, 60 * 60 * 1000)) {
      return res.status(429).json({ error: 'Too many AI explanations. Please try again later.' });
    }
    const ai = getAiClient();
    if (!ai) {
      return res.status(503).json({ error: 'Gemini API key is not configured on the server.' });
    }
    const q = typeof req.body?.q === 'string' ? req.body.q.slice(0, 2000) : '';
    const options = Array.isArray(req.body?.options) ? req.body.options.map(String).slice(0, 8) : [];
    const correctIndex = Number(req.body?.correctIndex ?? -1);
    const pickedIndex = Number(req.body?.pickedIndex ?? -1);

    if (!q || !options.length) {
      return res.status(400).json({ error: 'Question and options are required.' });
    }

    const prompt =
      'You are a kind, fun teacher for a student who does not like studying. In simple Hinglish, max 5 short lines, explain why the right option is right' +
      (pickedIndex >= 0 ? " and why the student's option is wrong" : '') +
      ', and give a quick trick if there is one.\nQuestion: ' +
      q +
      '\nOptions: ' +
      options.map((o: string, j: number) => 'ABCDEFGH'[j] + ') ' + o).join(' ; ') +
      '\nRight option: ' +
      (correctIndex >= 0 ? 'ABCDEFGH'[correctIndex] : 'unknown, solve it yourself') +
      '\nStudent chose: ' +
      (pickedIndex >= 0 ? 'ABCDEFGH'[pickedIndex] : 'nothing');

    try {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const stream = await ai.interactions.create({
        model: GEMINI_MODEL,
        input: prompt,
        stream: true,
        store: false,
      });

      let fullText = '';
      for await (const event of stream) {
        if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
          fullText += event.delta.text;
          res.write(`data: ${JSON.stringify({ delta: event.delta.text, text: fullText })}\n\n`);
        }
      }
      res.write(`data: ${JSON.stringify({ done: true, text: fullText })}\n\n`);
      res.end();
    } catch (err) {
      console.error('Gemini explain error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'AI could not answer. Try again.' });
      } else {
        res.write(`data: ${JSON.stringify({ error: 'AI could not answer. Try again.' })}\n\n`);
        res.end();
      }
    }
  });

  app.post('/api/gemini/extract-image', requireAdmin, async (req, res) => {
    const ai = getAiClient();
    if (!ai) {
      return res.status(503).json({ error: 'Gemini API key is not configured on the server.' });
    }
    const imageBase64 = typeof req.body?.imageBase64 === 'string' ? req.body.imageBase64 : '';
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'image/jpeg';

    if (!imageBase64 || !/^image\/(jpeg|jpg|png|webp|gif)$/i.test(mimeType)) {
      return res.status(400).json({ error: 'Valid base64 image and MIME type required.' });
    }

    try {
      const interaction = await ai.interactions.create({
        model: GEMINI_MODEL,
        input: [
          {
            type: 'image',
            mime_type: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType,
            data: imageBase64,
          },
          {
            type: 'text',
            text: IMAGE_EXTRACT_PROMPT,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              subject: { type: 'string' },
              questions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    q: { type: 'string' },
                    o: { type: 'array', items: { type: 'string' } },
                    a: { type: 'integer' },
                  },
                  required: ['q', 'o', 'a'],
                },
              },
            },
            required: ['title', 'subject', 'questions'],
          },
        },
        store: false,
      });

      const parsed = JSON.parse(interaction.output_text || '{}') as {
        title?: string;
        subject?: string;
        questions?: unknown[];
      };
      const questions = Array.isArray(parsed.questions)
        ? parsed.questions.map(sanitizeQuestionInput).filter((x): x is NonNullable<typeof x> => Boolean(x))
        : [];
      res.json({
        title: String(parsed.title || '').slice(0, 40),
        subject: String(parsed.subject || '').slice(0, 20),
        questions,
      });
    } catch (err) {
      console.error('Gemini extract-image error:', err);
      res.status(500).json({ error: 'Could not read image with AI. Try a clearer image.' });
    }
  });

  app.post('/api/gemini/daily-mock', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const ai = getAiClient();
    if (!ai) {
      return res.status(503).json({ error: 'Gemini API key is not configured on the server.' });
    }
    const topics =
      typeof req.body?.topics === 'string' && req.body.topics.trim()
        ? req.body.topics.trim().slice(0, 400)
        : 'Maths: Average, Percentage, Ratio, Profit and Loss, Simple Interest, Time and Work';
    const n = Math.max(5, Math.min(30, Number(req.body?.count || 10)));

    try {
      const oldStems = store.tests
        .flatMap((z) => z.qs.map((q) => q.q.slice(0, 80)))
        .slice(-80);

      const gen = await ai.interactions.create({
        model: GEMINI_MODEL,
        input:
          `You are a mock test setter. Write ${n} brand new multiple-choice questions in English for the daily mock on: ${topics}. Mixed easy to hard, 4 options each with exactly one correct, no duplicates, no questions that need a figure. Do NOT repeat or closely copy any of these old questions: ` +
          JSON.stringify(oldStems) +
          '\nSolve each question carefully and double check the correct index. Return ONLY JSON: {"subject":"...","questions":[{"q":"...","o":["..","..","..",".."],"a":0}]}',
        generation_config: { thinking_level: 'high' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              subject: { type: 'string' },
              questions: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    q: { type: 'string' },
                    o: { type: 'array', items: { type: 'string' } },
                    a: { type: 'integer' },
                  },
                  required: ['q', 'o', 'a'],
                },
              },
            },
            required: ['subject', 'questions'],
          },
        },
        store: false,
      });

      const parsed = JSON.parse(gen.output_text || '{}') as { subject?: string; questions?: unknown[] };
      let qs = (Array.isArray(parsed.questions) ? parsed.questions : [])
        .map(sanitizeQuestionInput)
        .filter((x): x is NonNullable<ReturnType<typeof sanitizeQuestionInput>> => Boolean(x))
        .filter((x) => x.a >= 0);

      if (!qs.length) {
        return res.status(500).json({ error: 'Could not generate valid questions. Try again.' });
      }

      let removedCount = 0;
      const verified = await verifyMcqAnswers(ai, qs);
      if (verified) {
        const kept = qs.filter((z, j) => verified[j] === z.a);
        const diff = qs.length - kept.length;
        if (kept.length >= Math.ceil(n / 2)) {
          qs = kept;
          removedCount = diff;
        }
      }

      const minutes = closestDuration(Math.ceil((qs.length * 1.5) / 15) * 15);
      const test: TestRecord = {
        id: `t${Date.now()}`,
        title: 'Daily ' + new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
        sub: String(parsed.subject || '').slice(0, 20),
        min: minutes,
        n: qs.length,
        negMark: 0,
        published: true,
        qs,
        createdAt: Date.now(),
      };
      store.tests.push(test);
      addAdminLog(req.admin!.email, 'DAILY_MOCK', `Generated "${test.title}" (${test.n} Q)`);
      await persistStore();

      res.json({ test, removedCount });
    } catch (err) {
      console.error('Gemini daily-mock error:', err);
      res.status(500).json({ error: 'Could not make the mock. Try again.' });
    }
  });

  app.post('/api/gemini/assistant', requireAdmin, async (req: AuthedAdminRequest, res) => {
    const ai = getAiClient();
    if (!ai) {
      return res.status(503).json({ error: 'Gemini API key is not configured on the server.' });
    }

    const messages = Array.isArray(req.body?.messages) ? req.body.messages.slice(-12) : [];
    const attachments = Array.isArray(req.body?.attachments) ? req.body.attachments.slice(0, 8) : [];

    if (!messages.length && !attachments.length) {
      return res.status(400).json({ error: 'Message or attachment required.' });
    }

    const tools = [
      {
        type: 'function' as const,
        name: 'create_mock',
        description:
          'Create a timed multiple-choice mock test and make it live for students at once. Use whenever the admin asks for a mock test or questions on any topic.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short name, max 4 words' },
            subject: { type: 'string' },
            minutes: { type: 'integer', description: 'Time limit: 15, 30, 60, 120, 180 or 240' },
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  q: { type: 'string' },
                  o: { type: 'array', items: { type: 'string' }, description: 'Option texts without A/B/C/D labels, usually 4' },
                  a: { type: 'integer', description: '0-based index of the single correct option' },
                },
                required: ['q', 'o', 'a'],
              },
            },
          },
          required: ['title', 'questions'],
        },
      },
      {
        type: 'function' as const,
        name: 'set_answer',
        description: 'Change the stored correct option of one question in an existing test.',
        parameters: {
          type: 'object',
          properties: {
            test_title: { type: 'string' },
            question_no: { type: 'integer' },
            option_letter: { type: 'string', description: 'A, B, C or D' },
          },
          required: ['test_title', 'question_no', 'option_letter'],
        },
      },
      {
        type: 'function' as const,
        name: 'add_questions',
        description: 'Append questions to an existing test.',
        parameters: {
          type: 'object',
          properties: {
            test_title: { type: 'string' },
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  q: { type: 'string' },
                  o: { type: 'array', items: { type: 'string' } },
                  a: { type: 'integer' },
                },
                required: ['q', 'o', 'a'],
              },
            },
          },
          required: ['test_title', 'questions'],
        },
      },
      {
        type: 'function' as const,
        name: 'edit_question',
        description: 'Change the text, options or correct answer of one question in an existing test.',
        parameters: {
          type: 'object',
          properties: {
            test_title: { type: 'string' },
            question_no: { type: 'integer' },
            q: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } },
            answer_letter: { type: 'string' },
          },
          required: ['test_title', 'question_no'],
        },
      },
      {
        type: 'function' as const,
        name: 'remove_question',
        description: 'Remove one question from an existing test.',
        parameters: {
          type: 'object',
          properties: {
            test_title: { type: 'string' },
            question_no: { type: 'integer' },
          },
          required: ['test_title', 'question_no'],
        },
      },
      {
        type: 'function' as const,
        name: 'update_test',
        description: 'Rename a test or change its time limit.',
        parameters: {
          type: 'object',
          properties: {
            test_title: { type: 'string' },
            new_title: { type: 'string' },
            minutes: { type: 'integer', description: '15, 30, 60, 120, 180 or 240' },
          },
          required: ['test_title'],
        },
      },
      {
        type: 'function' as const,
        name: 'delete_test',
        description: 'Delete a test permanently. Only call after the admin clearly confirmed, with confirmed true.',
        parameters: {
          type: 'object',
          properties: {
            test_title: { type: 'string' },
            confirmed: { type: 'boolean' },
          },
          required: ['test_title', 'confirmed'],
        },
      },
      {
        type: 'function' as const,
        name: 'reset_attempt',
        description: 'Delete one student attempt so the student can retake the test.',
        parameters: {
          type: 'object',
          properties: {
            test_title: { type: 'string' },
            student_id: { type: 'string' },
          },
          required: ['test_title', 'student_id'],
        },
      },
      {
        type: 'function' as const,
        name: 'rename_student',
        description: 'Change a student name everywhere.',
        parameters: {
          type: 'object',
          properties: {
            student_id: { type: 'string' },
            new_name: { type: 'string' },
          },
          required: ['student_id', 'new_name'],
        },
      },
    ];

    const executeTool = async (name: string, args: Record<string, unknown>) => {
      try {
        if (name === 'create_mock') {
          const qs = (Array.isArray(args.questions) ? args.questions : [])
            .slice(0, 60)
            .map(sanitizeQuestionInput)
            .filter((x): x is NonNullable<ReturnType<typeof sanitizeQuestionInput>> => Boolean(x))
            .filter((x) => x.a >= 0);
          if (!qs.length) throw new Error('No valid questions. Each needs q, o (options) and a (index).');
          const m = Number(args.minutes) || Math.max(15, Math.min(240, Math.ceil((qs.length * 1.5) / 15) * 15));
          const mn = closestDuration(m);
          const flagged: number[] = [];
          const verified = await verifyMcqAnswers(ai, qs);
          if (verified) {
            verified.forEach((k, j) => {
              if (qs[j] && k !== qs[j].a) flagged.push(j + 1);
            });
          }
          const test: TestRecord = {
            id: `t${Date.now()}`,
            title: String(args.title || 'Mock').slice(0, 40),
            sub: String(args.subject || '').slice(0, 20),
            min: mn,
            n: qs.length,
            negMark: 0,
            published: true,
            qs,
            createdAt: Date.now(),
          };
          store.tests.push(test);
          addAdminLog(req.admin!.email, 'AI_CREATE_MOCK', `AI created "${test.title}" (${qs.length} Q)`);
          await persistStore();
          return {
            created: true,
            title: test.title,
            questions: qs.length,
            minutes: mn,
            verifier_disagrees_on_questions: flagged,
          };
        }

        if (name === 'set_answer') {
          const x = findTestByTitle(String(args.test_title || ''));
          const qIdx = Number(args.question_no) - 1;
          const q = x.qs[qIdx];
          const j = 'ABCDEFGH'.indexOf(String(args.option_letter || '').toUpperCase());
          if (!q || j < 0 || j >= q.o.length) throw new Error('Bad question or option');
          q.a = j;
          Object.values(store.att).filter((a) => a.tid === x.id).forEach((a) => recomputeAttemptScore(x, a));
          syncWinnerForTest(x.id);
          await persistStore();
          return { ok: true };
        }

        if (name === 'add_questions') {
          const x = findTestByTitle(String(args.test_title || ''));
          const added = (Array.isArray(args.questions) ? args.questions : [])
            .map(sanitizeQuestionInput)
            .filter((z): z is NonNullable<typeof z> => Boolean(z));
          if (!added.length) throw new Error('No valid questions');
          x.qs = x.qs.concat(added);
          x.n = x.qs.length;
          await persistStore();
          return { ok: true, total: x.n };
        }

        if (name === 'edit_question') {
          const x = findTestByTitle(String(args.test_title || ''));
          const z = x.qs[Number(args.question_no) - 1];
          if (!z) throw new Error('Bad question number');
          if (typeof args.q === 'string' && args.q.trim()) z.q = args.q.trim();
          if (Array.isArray(args.options) && args.options.length >= 2) z.o = args.options.map(String);
          if (typeof args.answer_letter === 'string' && args.answer_letter) {
            const j = 'ABCDEFGH'.indexOf(args.answer_letter.toUpperCase());
            if (j < 0 || j >= z.o.length) throw new Error('Bad option');
            z.a = j;
          } else if (z.a >= z.o.length) {
            z.a = -1;
          }
          Object.values(store.att).filter((a) => a.tid === x.id).forEach((a) => recomputeAttemptScore(x, a));
          syncWinnerForTest(x.id);
          await persistStore();
          return { ok: true };
        }

        if (name === 'remove_question') {
          const x = findTestByTitle(String(args.test_title || ''));
          const idx = Number(args.question_no) - 1;
          if (!x.qs[idx]) throw new Error('Bad question number');
          x.qs.splice(idx, 1);
          x.n = x.qs.length;
          await persistStore();
          return { ok: true, total: x.n };
        }

        if (name === 'update_test') {
          const x = findTestByTitle(String(args.test_title || ''));
          if (typeof args.new_title === 'string' && args.new_title.trim()) {
            x.title = args.new_title.trim().slice(0, 40);
          }
          if (Number(args.minutes) > 0) {
            x.min = closestDuration(Number(args.minutes));
          }
          await persistStore();
          return { ok: true, title: x.title, minutes: x.min };
        }

        if (name === 'delete_test') {
          if (args.confirmed !== true) throw new Error('Ask the admin to confirm first');
          const x = findTestByTitle(String(args.test_title || ''));
          store.tests = store.tests.filter((t) => t.id !== x.id);
          delete store.win[x.id];
          Object.keys(store.att).forEach((k) => {
            if (store.att[k].tid === x.id) delete store.att[k];
          });
          await persistStore();
          return { ok: true, deleted: x.title };
        }

        if (name === 'reset_attempt') {
          const x = findTestByTitle(String(args.test_title || ''));
          const k = `${x.id}_${String(args.student_id || '').replace('#', '')}`;
          if (!store.att[k]) throw new Error('No attempt found');
          delete store.att[k];
          syncWinnerForTest(x.id);
          await persistStore();
          return { ok: true };
        }

        if (name === 'rename_student') {
          const id = String(args.student_id || '').replace('#', '');
          const n = String(args.new_name || '').trim().slice(0, 30);
          const list = Object.values(store.att).filter((z) => z.sid === id);
          if (!n || (!list.length && !store.students[id])) throw new Error('Student not found');
          if (store.students[id]) store.students[id].name = n;
          list.forEach((z) => {
            z.name = n;
          });
          Object.keys(store.win).forEach((tid) => syncWinnerForTest(tid));
          await persistStore();
          return { ok: true };
        }

        return { error: `Unknown tool: ${name}` };
      } catch (err) {
        return { error: err instanceof Error ? err.message : 'Tool execution failed' };
      }
    };

    try {
      const systemInstruction = ADMIN_ASSISTANT_RULES + buildAiContext();
      const historyTurns = messages.map((m: { role?: string; content?: string }, idx: number) => {
        const isLastUser = idx === messages.length - 1 && m.role === 'user';
        const textBlock = {
          type: 'text' as const,
          text: String(m.content || (isLastUser && attachments.length ? 'Please check the attached file(s).' : '')),
        };
        const contentBlocks: Array<{ type: 'text'; text: string } | { type: 'image'; mime_type: string; data: string }> = [
          textBlock,
        ];
        if (isLastUser && attachments.length) {
          for (const att of attachments) {
            if (att && typeof att.data === 'string' && typeof att.mimeType === 'string') {
              contentBlocks.push({
                type: 'image',
                mime_type: att.mimeType === 'image/jpg' ? 'image/jpeg' : att.mimeType,
                data: att.data,
              });
            }
          }
        }
        return {
          role: m.role === 'assistant' ? ('model' as const) : ('user' as const),
          content: contentBlocks,
        };
      });

      let interaction = await ai.interactions.create({
        model: GEMINI_MODEL,
        input: historyTurns,
        system_instruction: systemInstruction,
        tools,
      });

      let mutated = false;
      for (let round = 0; round < 6; round++) {
        const calls = (interaction.steps ?? []).filter(
          (step): step is Extract<typeof step, { type: 'function_call' }> => step.type === 'function_call'
        );
        if (!calls.length) break;
        mutated = true;

        const resultSteps = await Promise.all(
          calls.map(async (call) => {
            const output = await executeTool(call.name, (call.arguments || {}) as Record<string, unknown>);
            return {
              type: 'function_result' as const,
              call_id: call.id,
              name: call.name,
              result: JSON.stringify(output),
            };
          })
        );

        interaction = await ai.interactions.create({
          model: GEMINI_MODEL,
          previous_interaction_id: interaction.id,
          input: resultSteps,
          system_instruction: systemInstruction,
          tools,
        });
      }

      res.json({
        text: interaction.output_text || 'Done.',
        mutated,
      });
    } catch (err) {
      console.error('Gemini assistant error:', err);
      res.status(500).json({ error: 'AI could not answer. Try again.' });
    }
  });

  // --- Frontend: the single-file app in /public ---
  const publicDir = path.resolve(process.cwd(), 'public');
  app.use(express.static(publicDir));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Think Extraordinary server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
