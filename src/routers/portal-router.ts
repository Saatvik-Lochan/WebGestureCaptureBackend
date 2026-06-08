// Unified portal: owner-managed projects + participants (in-lab and Prolific).
// Two roles, two auth gates:
//   - Owner: needs ADMIN_PASSWORD + project_password. Manages everything.
//   - Participant: needs project_name + unique_code. Sees only their own page.
// Prolific participants flow through /prolific/* and are allocated on-the-fly
// at consent time by /portal-api/prolific/allocate.

import { Router, Response, Request, NextFunction } from "express";
import Datastore from "@seald-io/nedb";
import { hash, compare } from "bcrypt";
import jwt from "jsonwebtoken";
import multer from "multer";
import { mkdirSync, existsSync, createReadStream, writeFileSync, statSync, readdirSync, unlinkSync, rmSync } from "fs";
import { extname, join, basename } from "path";
import { randomBytes } from "crypto";
import { __rootdir } from "../database-util.js";

interface ProjectDoc {
    project_name: string;
    encryptedPass: string;
    is_prolific: boolean;
    access_id?: string;                    // matches ?ACCESS_ID=... in the Prolific entry URL
    prolific_completion_link?: string;     // full Prolific submissions/complete URL (used by the Done page redirect)
    demo_links: string[];                  // free-form URLs
    survey_url?: string;                   // legacy (in-lab/old Prolific only)
    instructions?: string;                 // free-form text shown to Prolific participants
    has_model: boolean;
    has_pis: boolean;
    has_consent_template: boolean;
    has_demographic_template: boolean;
    created_at: number;
    updated_at: number;
}

interface ParticipantDoc {
    project_name: string;
    unique_code: string;                   // server-generated, unique within project
    participant_link: string;              // pasted by owner
    participant_id_in_link?: string;       // parsed from `participant=N-xxx`
    // Prolific-only fields:
    prolific_link?: string;                // full Prolific URL with placeholders, as pasted
    prolific_pid?: string;                 // filled in on first Prolific click
    access_id?: string;                    // ACCESS_ID seen at allocation time
    prolific_session_id?: string;
    claimed_at?: number;
    consent_uploaded_at?: number;
    consent_filename?: string;
    demographic_uploaded_at?: number;
    demographic_filename?: string;
    survey_results_filenames?: string[];
    completed_at?: number;
    added_at: number;
    // New-style Prolific consent (checkbox-based, not a PDF upload).
    // Set when the participant clicks Next on the consent page at /prolific/consent/.
    prolific_consent_at?: number;
    // New-style Prolific capture confirmation + post-study questionnaires.
    capture_confirmed_at?: number;
    capture_file_count?: number;
    capture_override?: boolean;            // true if confirmed without data on server
    demographic_filled_at?: number;
    demographic_data?: {
        sex?: string;
        age?: string;
        vr_experience?: string;
        capture_experience?: string;
        handedness?: string;
    };
    usability_filled_at?: number;
    usability_data?: {
        easy_to_use?: string;
        instructions_clear?: string;
        could_perform?: string;
        would_use_again?: string;
        liked?: string;
        frustrating?: string;
        suggestions?: string;
    };
}

const projectsDb = new Datastore<ProjectDoc>({
    filename: join(__rootdir, "db", "portal_projects.db"),
    autoload: true
});

const participantsDb = new Datastore<ParticipantDoc>({
    filename: join(__rootdir, "db", "portal_participants.db"),
    autoload: true
});

// Overflow log: every time the prolific/allocate endpoint runs out of slots,
// we record the click here so the researcher can see how many extra participants
// tried to enter. Tiny collection — one row per failed attempt.
interface OverflowDoc {
    project_name: string;
    prolific_pid: string;
    access_id: string;
    session_id: string;
    attempted_at: number;
}
const overflowDb = new Datastore<OverflowDoc>({
    filename: join(__rootdir, "db", "portal_overflow.db"),
    autoload: true
});

// On-disk layout under /var/www/gesturelogger/portal/
//   models/<project>/model.onnx               -- served as static
//   docs/<project>/{PIS,consent,demographic}.pdf
//   uploads/consent/<project>/<unique>.<ext>
//   uploads/demographic/<project>/<unique>.<ext>
//   uploads/survey_results/<project>/<unique>/<filename.txt>
const PORTAL_ROOT = "/var/www/gesturelogger/portal";
const MODELS_DIR = join(PORTAL_ROOT, "models");
const DOCS_DIR = join(PORTAL_ROOT, "docs");
const CONSENT_DIR = join(PORTAL_ROOT, "uploads", "consent");
const DEMOGRAPHIC_DIR = join(PORTAL_ROOT, "uploads", "demographic");
const SURVEY_RESULTS_DIR = join(PORTAL_ROOT, "uploads", "survey_results");

const upload = multer({ limits: { fileSize: 100 * 1024 * 1024 } });

// ---------- NeDB promise helpers ----------
function findOne<T>(db: Datastore<T>, q: object): Promise<T | null> {
    return new Promise((res, rej) => db.findOne(q, (e: Error, d: T) => e ? rej(e) : res(d)));
}
function findAll<T>(db: Datastore<T>, q: object, sort?: object): Promise<T[]> {
    return new Promise((res, rej) => {
        const cursor: any = db.find(q);
        if (sort) cursor.sort(sort);
        cursor.exec((e: Error, d: T[]) => e ? rej(e) : res(d));
    });
}
function insertOne<T>(db: Datastore<T>, doc: T): Promise<T> {
    return new Promise((res, rej) => db.insert(doc, (e: Error, d: T) => e ? rej(e) : res(d)));
}
function updateOne<T>(db: Datastore<T>, q: object, u: object): Promise<number> {
    return new Promise((res, rej) => db.update(q, u, {}, (e: Error, n: number) => e ? rej(e) : res(n)));
}
function removeOne<T>(db: Datastore<T>, q: object): Promise<number> {
    return new Promise((res, rej) => db.remove(q, {}, (e: Error, n: number) => e ? rej(e) : res(n)));
}

// ---------- Validation ----------
function isValidName(s: unknown): s is string {
    return typeof s === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s);
}

function parseParticipantIdFromLink(link: string): string | undefined {
    try {
        const u = new URL(link);
        const p = u.searchParams.get("participant");
        if (!p) return undefined;
        // Format observed: "<id>-<urlCode>" or just "<id>"
        return p.split("-")[0];
    } catch {
        return undefined;
    }
}

// Letters used in unique codes. 'l' is excluded because it looks like '1' or
// 'I' when typed on a VR headset's keyboard. 25 letters * 1000 = 25000 codes
// per project, still plenty.
const CODE_ALPHABET = "abcdefghijkmnopqrstuvwxyz";

function makeUniqueCode(): string {
    // Short, human-friendly: 1 lowercase letter + 3 digits. Collisions are
    // checked & retried at insert time.
    const buf = randomBytes(2);
    const letter = CODE_ALPHABET[buf[0] % CODE_ALPHABET.length];
    const n = ((buf[0] << 8) | buf[1]) % 1000;
    return letter + n.toString().padStart(3, "0");
}

// ---------- Middleware ----------
interface OwnerReq extends Request {
    owner?: { project_name: string };
}
interface ParticipantReq extends Request {
    participant?: { project_name: string; unique_code: string };
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
    if (!process.env.ADMIN_PASSWORD) return res.status(500).send("ADMIN_PASSWORD not configured");
    const pw = (req.headers["x-admin-password"] as string) || req.body?.admin_password;
    if (pw !== process.env.ADMIN_PASSWORD) return res.status(401).send("Invalid admin password");
    next();
}

function verifyOwnerToken(req: OwnerReq, res: Response, next: NextFunction) {
    const token = (req.headers["x-owner-token"] as string) || req.body?.token;
    if (!token) return res.status(403).send("Owner token required");
    try {
        const d = jwt.verify(token, process.env.TOKEN_KEY) as any;
        if (d?.role !== "owner" || !d?.project_name) return res.status(401).send("Invalid token payload");
        if (req.params.project && d.project_name !== req.params.project) {
            return res.status(403).send("Token does not match project");
        }
        req.owner = { project_name: d.project_name };
        next();
    } catch {
        return res.status(401).send("Invalid token");
    }
}

function verifyParticipantToken(req: ParticipantReq, res: Response, next: NextFunction) {
    const token = (req.headers["x-participant-token"] as string) || req.body?.token;
    if (!token) return res.status(403).send("Participant token required");
    try {
        const d = jwt.verify(token, process.env.TOKEN_KEY) as any;
        if (d?.role !== "participant" || !d?.project_name || !d?.unique_code) {
            return res.status(401).send("Invalid token payload");
        }
        if (req.params.project && d.project_name !== req.params.project) {
            return res.status(403).send("Token does not match project");
        }
        if (req.params.code && d.unique_code !== req.params.code) {
            return res.status(403).send("Token does not match participant");
        }
        req.participant = { project_name: d.project_name, unique_code: d.unique_code };
        next();
    } catch {
        return res.status(401).send("Invalid token");
    }
}

export const portalRouter = Router();

// =========================================================================
// PROJECT MANAGER ROUTES
// =========================================================================

// Create a new project (admin pw + new project credentials)
portalRouter.post("/manager/create-project", requireAdmin, async (req: Request, res: Response) => {
    try {
        const { project_name, project_password } = req.body ?? {};
        if (!isValidName(project_name)) return res.status(400).send("Invalid project_name");
        if (typeof project_password !== "string" || project_password.length < 4) {
            return res.status(400).send("project_password must be at least 4 characters");
        }

        const existing = await findOne(projectsDb, { project_name });
        if (existing) return res.status(409).send("Project name already exists");

        const encryptedPass = await hash(project_password, 10);
        const now = Date.now();
        await insertOne(projectsDb, {
            project_name,
            encryptedPass,
            is_prolific: false,
            demo_links: [],
            has_model: false,
            has_pis: false,
            has_consent_template: false,
            has_demographic_template: false,
            created_at: now,
            updated_at: now
        });

        const token = jwt.sign({ role: "owner", project_name }, process.env.TOKEN_KEY, { expiresIn: "14d" });
        return res.status(201).json({ token, project_name });
    } catch (err) {
        console.log("create-project error:", err);
        return res.status(500).send("Unknown error");
    }
});

// Log in to manage an existing project (admin pw + project credentials)
portalRouter.post("/manager/login", requireAdmin, async (req: Request, res: Response) => {
    try {
        const { project_name, project_password } = req.body ?? {};
        if (!isValidName(project_name) || typeof project_password !== "string") {
            return res.status(400).send("Invalid request");
        }

        const proj = await findOne(projectsDb, { project_name });
        if (!proj || !(await compare(project_password, proj.encryptedPass))) {
            return res.status(401).send("Invalid project credentials");
        }

        const token = jwt.sign({ role: "owner", project_name }, process.env.TOKEN_KEY, { expiresIn: "14d" });
        return res.status(200).json({ token, project_name });
    } catch (err) {
        console.log("manager login error:", err);
        return res.status(500).send("Unknown error");
    }
});

// Read full project state (owner JWT)
portalRouter.get("/manager/:project/info", verifyOwnerToken, async (req: OwnerReq, res: Response) => {
    try {
        const { project } = req.params;
        const proj = await findOne(projectsDb, { project_name: project });
        if (!proj) return res.status(404).send("Not found");
        const participants = await findAll(participantsDb, { project_name: project }, { added_at: 1 });
        const overflow = await findAll(overflowDb, { project_name: project }, { attempted_at: 1 });
        return res.status(200).json({
            project: {
                project_name: proj.project_name,
                is_prolific: proj.is_prolific,
                access_id: proj.access_id || "",
                prolific_completion_link: proj.prolific_completion_link || "",
                demo_links: proj.demo_links,
                survey_url: proj.survey_url || "",
                instructions: proj.instructions || "",
                has_model: proj.has_model,
                has_pis: proj.has_pis,
                has_consent_template: proj.has_consent_template,
                has_demographic_template: proj.has_demographic_template,
                updated_at: proj.updated_at
            },
            participants: participants.map(p => ({
                unique_code: p.unique_code,
                participant_link: p.participant_link,
                participant_id_in_link: p.participant_id_in_link || "",
                prolific_link: p.prolific_link || "",
                prolific_pid: p.prolific_pid || "",
                access_id: p.access_id || "",
                prolific_session_id: p.prolific_session_id || "",
                claimed_at: p.claimed_at || 0,
                consent_uploaded_at: p.consent_uploaded_at || 0,
                demographic_uploaded_at: p.demographic_uploaded_at || 0,
                survey_results_filenames: p.survey_results_filenames || [],
                survey_results_count: (p.survey_results_filenames || []).length,
                completed_at: p.completed_at || 0,
                added_at: p.added_at,
                // New-style Prolific flow fields (visible to manager so they can see progress)
                prolific_consent_at: p.prolific_consent_at || 0,
                capture_confirmed_at: p.capture_confirmed_at || 0,
                capture_file_count: p.capture_file_count || 0,
                capture_override: !!p.capture_override,
                demographic_filled_at: p.demographic_filled_at || 0,
                demographic_data: p.demographic_data || null,
                usability_filled_at: p.usability_filled_at || 0,
                usability_data: p.usability_data || null
            })),
            overflow: overflow.map(o => ({
                prolific_pid: o.prolific_pid,
                access_id: o.access_id,
                session_id: o.session_id,
                attempted_at: o.attempted_at
            }))
        });
    } catch (err) {
        console.log("manager info error:", err);
        return res.status(500).send("Unknown error");
    }
});

// Update project-level fields (mode, demo links, survey URL, instructions, study id)
portalRouter.put("/manager/:project/info", verifyOwnerToken, async (req: OwnerReq, res: Response) => {
    try {
        const { project } = req.params;
        const { is_prolific, access_id, prolific_completion_link, demo_links, survey_url, instructions } = req.body ?? {};

        const proj = await findOne(projectsDb, { project_name: project });
        if (!proj) return res.status(404).send("Not found");

        // Validate
        if (typeof is_prolific !== "boolean") return res.status(400).send("is_prolific must be boolean");
        if (!Array.isArray(demo_links) || demo_links.some(l => typeof l !== "string")) {
            return res.status(400).send("demo_links must be string[]");
        }
        if (survey_url !== undefined && typeof survey_url !== "string") {
            return res.status(400).send("survey_url must be string");
        }
        if (instructions !== undefined && typeof instructions !== "string") {
            return res.status(400).send("instructions must be string");
        }
        if (access_id !== undefined && typeof access_id !== "string") {
            return res.status(400).send("access_id must be string");
        }
        if (prolific_completion_link !== undefined && typeof prolific_completion_link !== "string") {
            return res.status(400).send("prolific_completion_link must be string");
        }

        // Lock mode if participants exist
        const partCount = (await findAll(participantsDb, { project_name: project })).length;
        if (partCount > 0 && is_prolific !== proj.is_prolific) {
            return res.status(409).send("Cannot change Prolific mode after participants are added. Delete participants first.");
        }

        // Enforce ACCESS_ID uniqueness across Prolific projects. Without this,
        // two projects with the same ACCESS_ID would race for incoming
        // /prolific?ACCESS_ID=... clicks and only one would be reachable.
        if (is_prolific && access_id) {
            const conflict = await findOne(projectsDb, {
                is_prolific: true,
                access_id,
                project_name: { $ne: project } as any
            });
            if (conflict) {
                return res.status(409).send(
                    `ACCESS_ID '${access_id}' is already used by project '${conflict.project_name}'. ` +
                    `Each Prolific project needs its own ACCESS_ID.`
                );
            }
        }

        await updateOne(projectsDb, { project_name: project }, {
            $set: {
                is_prolific,
                access_id: access_id || "",
                prolific_completion_link: prolific_completion_link || "",
                demo_links,
                survey_url: survey_url || "",
                instructions: instructions || "",
                updated_at: Date.now()
            }
        });
        return res.status(200).send("Updated");
    } catch (err) {
        console.log("manager info update error:", err);
        return res.status(500).send("Unknown error");
    }
});

// Add a participant
portalRouter.post("/manager/:project/participants", verifyOwnerToken, async (req: OwnerReq, res: Response) => {
    try {
        const { project } = req.params;
        const { participant_link, prolific_link } = req.body ?? {};

        if (typeof participant_link !== "string" || !participant_link) {
            return res.status(400).send("participant_link required");
        }

        const proj = await findOne(projectsDb, { project_name: project });
        if (!proj) return res.status(404).send("Project not found");

        // prolific_link is a now-unused legacy field. We still accept it
        // silently (older callers may send empty strings) but no longer use it.
        if (prolific_link !== undefined && typeof prolific_link !== "string") {
            return res.status(400).send("If provided, prolific_link must be a string");
        }

        // Generate a unique_code; retry on collision (small space = 26000).
        let unique_code = "";
        for (let i = 0; i < 20; i++) {
            const candidate = makeUniqueCode();
            const clash = await findOne(participantsDb, { project_name: project, unique_code: candidate });
            if (!clash) { unique_code = candidate; break; }
        }
        if (!unique_code) {
            return res.status(507).send("Could not allocate a unique code; the project's code space is too crowded");
        }

        const doc: ParticipantDoc = {
            project_name: project,
            unique_code,
            participant_link,
            participant_id_in_link: parseParticipantIdFromLink(participant_link),
            added_at: Date.now()
        };
        if (proj.is_prolific && typeof prolific_link === "string" && prolific_link) {
            doc.prolific_link = prolific_link;
        }
        await insertOne(participantsDb, doc);
        return res.status(201).json({ unique_code });
    } catch (err) {
        console.log("add participant error:", err);
        return res.status(500).send("Unknown error");
    }
});

// Admin-only: delete an entire project + all its participants + every uploaded
// file. Belt-and-braces: we wipe portal_projects, portal_participants, and the
// overflow log for that project, plus every file on disk under that project's
// name. Requires the admin password (not the project password) so a leaked
// project password can't be used to destroy a study.
portalRouter.delete("/manager/:project", requireAdmin, async (req: Request, res: Response) => {
    try {
        const { project } = req.params;
        if (!isValidName(project)) return res.status(400).send("Invalid project name");

        const removed = await removeMany(projectsDb, { project_name: project });
        if (!removed) return res.status(404).send("Project not found");

        await removeMany(participantsDb, { project_name: project });
        await removeMany(overflowDb, { project_name: project });

        for (const dir of [
            join(MODELS_DIR, project),
            join(DOCS_DIR, project),
            join(CONSENT_DIR, project),
            join(DEMOGRAPHIC_DIR, project),
            join(SURVEY_RESULTS_DIR, project)
        ]) {
            if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
        }

        return res.status(200).send("Project deleted");
    } catch (err) {
        console.log("delete project error:", err);
        return res.status(500).send("Unknown error");
    }
});

function removeMany<T>(db: Datastore<T>, q: object): Promise<number> {
    return new Promise((resolve, reject) => {
        db.remove(q, { multi: true }, (e: Error, n: number) => e ? reject(e) : resolve(n));
    });
}

// Remove a participant
portalRouter.delete("/manager/:project/participants/:code", verifyOwnerToken, async (req: OwnerReq, res: Response) => {
    try {
        const { project, code } = req.params;
        const n = await removeOne(participantsDb, { project_name: project, unique_code: code });
        if (!n) return res.status(404).send("Not found");
        // Clean up any uploaded files for this participant
        for (const dir of [CONSENT_DIR, DEMOGRAPHIC_DIR]) {
            const d = join(dir, project);
            if (existsSync(d)) {
                for (const f of readdirSync(d)) {
                    if (f.startsWith(code + ".")) unlinkSync(join(d, f));
                }
            }
        }
        const sr = join(SURVEY_RESULTS_DIR, project, code);
        if (existsSync(sr)) rmSync(sr, { recursive: true, force: true });
        return res.status(200).send("Removed");
    } catch (err) {
        console.log("remove participant error:", err);
        return res.status(500).send("Unknown error");
    }
});

// Upload the project's ONNX model (one per project)
portalRouter.post(
    "/manager/:project/model",
    verifyOwnerToken,
    upload.single("model"),
    async (req: OwnerReq, res: Response) => {
        try {
            const { project } = req.params;
            if (!req.file) return res.status(400).send("No file uploaded");
            if (!req.file.originalname.toLowerCase().endsWith(".onnx")) {
                return res.status(400).send("Only .onnx files are allowed");
            }
            const dir = join(MODELS_DIR, project);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "model.onnx"), req.file.buffer);
            await updateOne(projectsDb, { project_name: project }, {
                $set: { has_model: true, updated_at: Date.now() }
            });
            return res.status(201).send("Model uploaded");
        } catch (err) {
            console.log("model upload error:", err);
            return res.status(500).send("Unknown error");
        }
    }
);

// Upload one of the per-project doc PDFs (Prolific projects only)
const DOC_TYPES = ["PIS", "consent", "demographic"] as const;
type DocType = typeof DOC_TYPES[number];
const DOC_DB_FLAG: Record<DocType, keyof ProjectDoc> = {
    PIS: "has_pis",
    consent: "has_consent_template",
    demographic: "has_demographic_template"
};
portalRouter.post(
    "/manager/:project/docs/:type",
    verifyOwnerToken,
    upload.single("file"),
    async (req: OwnerReq, res: Response) => {
        try {
            const { project } = req.params;
            const type = req.params.type as DocType;
            if (!DOC_TYPES.includes(type)) {
                return res.status(400).send(`type must be one of ${DOC_TYPES.join(", ")}`);
            }
            if (!req.file) return res.status(400).send("No file uploaded");
            if (!req.file.originalname.toLowerCase().endsWith(".pdf")) {
                return res.status(400).send("Only PDF accepted");
            }
            const dir = join(DOCS_DIR, project);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${type}.pdf`), req.file.buffer);
            await updateOne(projectsDb, { project_name: project }, {
                $set: { [DOC_DB_FLAG[type]]: true, updated_at: Date.now() }
            });
            return res.status(201).send("Uploaded");
        } catch (err) {
            console.log("doc upload error:", err);
            return res.status(500).send("Unknown error");
        }
    }
);

// Owner downloads. Files on disk are stored by unique_code (consent), but on
// download we present a more informative filename so the researcher can tell
// participants apart at a glance: e.g. consent_z114.pdf, demographic_z114.pdf,
// myresult_z114.txt for a survey file the participant called myresult.txt.
portalRouter.get(
    "/manager/:project/participants/:code/consent",
    verifyOwnerToken,
    async (req: OwnerReq, res: Response) => streamUploaded(req, res, CONSENT_DIR, "consent")
);
portalRouter.get(
    "/manager/:project/participants/:code/demographic",
    verifyOwnerToken,
    async (req: OwnerReq, res: Response) => streamUploaded(req, res, DEMOGRAPHIC_DIR, "demographic")
);
portalRouter.get(
    "/manager/:project/participants/:code/survey-result/:filename",
    verifyOwnerToken,
    async (req: OwnerReq, res: Response) => {
        const { project, code, filename } = req.params;
        const safe = basename(filename);
        const path = join(SURVEY_RESULTS_DIR, project, code, safe);
        if (!existsSync(path)) return res.status(404).send("Not found");
        const ext = extname(safe);
        const stem = ext ? safe.slice(0, -ext.length) : safe;
        const downloadName = `${stem}_${code}${ext}`;
        res.setHeader("Content-Disposition", `attachment; filename="${downloadName}"`);
        createReadStream(path).pipe(res);
    }
);

async function streamUploaded(req: Request, res: Response, dir: string, prefix: string) {
    const { project, code } = req.params;
    const d = join(dir, project);
    if (!existsSync(d)) return res.status(404).send("Not found");
    const match = readdirSync(d).find(f => f.startsWith(code + "."));
    if (!match) return res.status(404).send("Not found");
    const ext = extname(match);
    const downloadName = `${prefix}_${code}${ext}`;
    res.setHeader("Content-Disposition", `attachment; filename="${downloadName}"`);
    createReadStream(join(d, match)).pipe(res);
}

// CSV export
portalRouter.get("/manager/:project/csv", verifyOwnerToken, async (req: OwnerReq, res: Response) => {
    try {
        const { project } = req.params;
        const proj = await findOne(projectsDb, { project_name: project });
        if (!proj) return res.status(404).send("Not found");
        const parts = await findAll(participantsDb, { project_name: project }, { added_at: 1 });

        const escape = (v: any) => {
            const s = String(v ?? "");
            return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const cols = [
            // identity
            "unique_code", "participant_id_in_link", "participant_link",
            "prolific_pid", "prolific_session_id",
            // progress timestamps
            "added_at", "claimed_at", "prolific_consent_at",
            "capture_confirmed_at", "capture_file_count", "capture_override",
            "demographic_filled_at", "usability_filled_at", "completed_at",
            // demographic answers
            "demo_sex", "demo_age", "demo_vr_experience", "demo_capture_experience", "demo_handedness",
            // usability Likert
            "use_easy_to_use", "use_instructions_clear", "use_could_perform", "use_would_use_again",
            // usability open responses
            "use_liked", "use_frustrating", "use_suggestions"
        ];
        const lines: string[] = [];
        lines.push(`# project_name,${escape(proj.project_name)}`);
        lines.push(`# is_prolific,${proj.is_prolific}`);
        lines.push(`# access_id,${escape(proj.access_id || "")}`);
        lines.push(`# completion_link,${escape(proj.prolific_completion_link || "")}`);
        lines.push(`# demos_count,${proj.demo_links.length}`);
        lines.push(`# participants_count,${parts.length}`);
        lines.push(`# exported_at,${new Date().toISOString()}`);
        lines.push("");
        lines.push(cols.join(","));
        for (const p of parts) {
            const dd = p.demographic_data || {};
            const ud = p.usability_data || {};
            const row: any = {
                ...p,
                demo_sex: dd.sex,
                demo_age: dd.age,
                demo_vr_experience: dd.vr_experience,
                demo_capture_experience: dd.capture_experience,
                demo_handedness: dd.handedness,
                use_easy_to_use: ud.easy_to_use,
                use_instructions_clear: ud.instructions_clear,
                use_could_perform: ud.could_perform,
                use_would_use_again: ud.would_use_again,
                use_liked: ud.liked,
                use_frustrating: ud.frustrating,
                use_suggestions: ud.suggestions
            };
            lines.push(cols.map(c => escape(row[c])).join(","));
        }

        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", `attachment; filename="${project}.csv"`);
        return res.status(200).send(lines.join("\n"));
    } catch (err) {
        console.log("csv error:", err);
        return res.status(500).send("Unknown error");
    }
});

// =========================================================================
// PARTICIPANT ROUTES
// =========================================================================

// Login: enter project + unique_code (no admin code, no project password)
portalRouter.post("/participant/login", async (req: Request, res: Response) => {
    try {
        const { project_name, unique_code } = req.body ?? {};
        if (!isValidName(project_name) || typeof unique_code !== "string") {
            return res.status(400).send("Invalid request");
        }
        const p = await findOne(participantsDb, { project_name, unique_code });
        if (!p) return res.status(404).send("Unknown participant");
        const token = jwt.sign(
            { role: "participant", project_name, unique_code },
            process.env.TOKEN_KEY, { expiresIn: "7d" }
        );
        return res.status(200).json({ token });
    } catch (err) {
        console.log("participant login error:", err);
        return res.status(500).send("Unknown error");
    }
});

// ---------- Prolific flow (/prolific/*) ---------------------------------------
// Used by the multi-step funnel at gesturelogger.com/prolific.
// Behaviour:
//   - allocation is on-the-fly (no pre-bound prolific_link required)
//   - participant clicks through landing -> notice -> PIS -> consent BEFORE we
//     actually claim a slot, so abandoned sessions don't waste slots
//   - allocation happens when the participant ticks consent and clicks Next

// Lookup: project-existence check used by the early pages (no slot claim).
// Returns just enough info for the PIS page to know which PDF to embed.
portalRouter.get("/prolific/lookup", async (req: Request, res: Response) => {
    try {
        const access_id = String(req.query.ACCESS_ID || "");
        if (!access_id) return res.status(400).send("ACCESS_ID required");
        const proj = await findOne(projectsDb, { is_prolific: true, access_id });
        if (!proj) return res.status(404).send("This study is not configured. Please contact the researcher.");

        // Slot accounting — used by the landing page to early-detect a full study.
        const all = await findAll(participantsDb, { project_name: proj.project_name });
        const total = all.length;
        const free = all.filter(x => !x.prolific_pid).length;

        return res.status(200).json({
            project_name: proj.project_name,
            has_pis: proj.has_pis,
            slots_total: total,
            slots_free: free
        });
    } catch {
        return res.status(500).send("Unknown error");
    }
});

// Allocate (or resume) a slot for the PROLIFIC_PID. Idempotent: same PID always
// returns the same participant. First call also records prolific_consent_at.
portalRouter.post("/prolific/allocate", async (req: Request, res: Response) => {
    try {
        const { PROLIFIC_PID, ACCESS_ID, SESSION_ID } = req.body ?? {};
        const prolific_pid = String(PROLIFIC_PID || "");
        const access_id = String(ACCESS_ID || "");
        const session_id = String(SESSION_ID || "");
        if (!prolific_pid || !access_id) {
            return res.status(400).send("PROLIFIC_PID and ACCESS_ID required");
        }

        const proj = await findOne(projectsDb, { is_prolific: true, access_id });
        if (!proj) return res.status(404).send("This study is not configured");

        // Already claimed by this PID? Resume.
        let p = await findOne(participantsDb, {
            project_name: proj.project_name, prolific_pid
        });

        // If this PID has already completed the study, short-circuit and
        // send them straight to the Done page. Re-entering the funnel
        // would let them overwrite their original questionnaire answers.
        if (p && p.completed_at) {
            const token = jwt.sign(
                { role: "participant", project_name: proj.project_name, unique_code: p.unique_code },
                process.env.TOKEN_KEY, { expiresIn: "7d" }
            );
            return res.status(200).json({
                project_name: proj.project_name,
                unique_code: p.unique_code,
                token,
                completed: true,
                completion_link: proj.prolific_completion_link || ""
            });
        }

        if (!p) {
            // Find the first unclaimed participant in this project (any slot
            // without a prolific_pid is eligible — we no longer require the
            // legacy prolific_link marker).
            const all = await findAll(participantsDb, { project_name: proj.project_name });
            p = all.find(x => !x.prolific_pid) || null;
            if (!p) {
                // Log the overflow attempt so the manager can see it.
                await insertOne(overflowDb, {
                    project_name: proj.project_name,
                    prolific_pid,
                    access_id,
                    session_id,
                    attempted_at: Date.now()
                });
                return res.status(410).send("This study has just reached its participant limit. Please return your submission on Prolific so the slot can be released — you will not be charged for returning.");
            }

            await updateOne(participantsDb,
                { project_name: proj.project_name, unique_code: p.unique_code },
                {
                    $set: {
                        prolific_pid,
                        access_id,
                        prolific_session_id: session_id,
                        claimed_at: Date.now(),
                        prolific_consent_at: Date.now()
                    }
                }
            );
        } else if (!p.prolific_consent_at) {
            // Existing claim that hadn't recorded consent yet (rare).
            await updateOne(participantsDb,
                { project_name: proj.project_name, unique_code: p.unique_code },
                { $set: { prolific_consent_at: Date.now() } }
            );
        }

        const token = jwt.sign(
            { role: "participant", project_name: proj.project_name, unique_code: p.unique_code },
            process.env.TOKEN_KEY, { expiresIn: "7d" }
        );
        return res.status(200).json({
            project_name: proj.project_name,
            unique_code: p.unique_code,
            token
        });
    } catch (err) {
        console.log("prolific/allocate error:", err);
        return res.status(500).send("Unknown error");
    }
});

// --- New-Prolific-flow participant-side routes ---
// All gated by the participant token issued at /prolific/allocate.

// Look at backend/data_files/ to see whether the participant has captured any
// data files yet. Parses their participant_link to learn the PC tool's project
// name + participant id (the data-file naming convention is `<pcProj>-<pid>-...csv`).
portalRouter.get(
    "/prolific/:project/:code/capture-check",
    verifyParticipantToken,
    async (req: ParticipantReq, res: Response) => {
        try {
            const { project, code } = req.params;
            const p = await findOne(participantsDb, { project_name: project, unique_code: code });
            if (!p) return res.status(404).send("Not found");
            const pc = parsePcLink(p.participant_link);
            if (!pc) return res.status(200).json({ count: 0, has_data: false, reason: "could not parse participant_link" });

            const dataDir = join(__rootdir, "data_files");
            if (!existsSync(dataDir)) return res.status(200).json({ count: 0, has_data: false });
            const all = readdirSync(dataDir);
            const prefix = `${pc.pcProject}-${pc.pcParticipantId}-`;
            const matches = all.filter(f => f.startsWith(prefix));
            return res.status(200).json({
                count: matches.length,
                has_data: matches.length > 0
            });
        } catch (err) {
            console.log("capture-check error:", err);
            return res.status(500).send("Unknown error");
        }
    }
);

// Record the participant's confirmation that they finished capture. If
// `override=true`, accept their word even if the server can't see data yet
// (logged so the researcher knows).
portalRouter.post(
    "/prolific/:project/:code/confirm-capture",
    verifyParticipantToken,
    async (req: ParticipantReq, res: Response) => {
        try {
            const { project, code } = req.params;
            const override = !!(req.body && req.body.override);
            const p = await findOne(participantsDb, { project_name: project, unique_code: code });
            if (!p) return res.status(404).send("Not found");
            if (p.completed_at) return res.status(409).send("This participant has already completed the study.");

            const pc = parsePcLink(p.participant_link);
            const dataDir = join(__rootdir, "data_files");
            let count = 0;
            if (pc && existsSync(dataDir)) {
                const prefix = `${pc.pcProject}-${pc.pcParticipantId}-`;
                count = readdirSync(dataDir).filter(f => f.startsWith(prefix)).length;
            }
            if (count === 0 && !override) {
                return res.status(409).json({ count, has_data: false });
            }
            await updateOne(participantsDb,
                { project_name: project, unique_code: code },
                { $set: {
                    capture_confirmed_at: Date.now(),
                    capture_file_count: count,
                    capture_override: override
                }}
            );
            return res.status(200).json({ count, has_data: count > 0, override });
        } catch (err) {
            console.log("confirm-capture error:", err);
            return res.status(500).send("Unknown error");
        }
    }
);

// Save the demographic questionnaire.
portalRouter.post(
    "/prolific/:project/:code/demographic",
    verifyParticipantToken,
    async (req: ParticipantReq, res: Response) => {
        try {
            const { project, code } = req.params;
            const existing = await findOne(participantsDb, { project_name: project, unique_code: code });
            if (existing?.completed_at) return res.status(409).send("This participant has already completed the study.");

            const { sex, age, vr_experience, capture_experience, handedness } = req.body ?? {};
            const data = {
                sex: String(sex ?? ""),
                age: String(age ?? ""),
                vr_experience: String(vr_experience ?? ""),
                capture_experience: String(capture_experience ?? ""),
                handedness: String(handedness ?? "")
            };
            await updateOne(participantsDb,
                { project_name: project, unique_code: code },
                { $set: { demographic_filled_at: Date.now(), demographic_data: data } }
            );
            return res.status(200).send("Saved");
        } catch (err) {
            console.log("demographic error:", err);
            return res.status(500).send("Unknown error");
        }
    }
);

// Save the usability questionnaire AND mark the participant as completed.
// Returns the project's prolific_completion_link so the Done page can redirect
// the participant to Prolific to claim payment.
portalRouter.post(
    "/prolific/:project/:code/usability",
    verifyParticipantToken,
    async (req: ParticipantReq, res: Response) => {
        try {
            const { project, code } = req.params;
            const existing = await findOne(participantsDb, { project_name: project, unique_code: code });
            if (existing?.completed_at) return res.status(409).send("This participant has already completed the study.");

            const b = req.body ?? {};
            const data = {
                easy_to_use: String(b.easy_to_use ?? ""),
                instructions_clear: String(b.instructions_clear ?? ""),
                could_perform: String(b.could_perform ?? ""),
                would_use_again: String(b.would_use_again ?? ""),
                liked: String(b.liked ?? ""),
                frustrating: String(b.frustrating ?? ""),
                suggestions: String(b.suggestions ?? "")
            };
            const now = Date.now();
            await updateOne(participantsDb,
                { project_name: project, unique_code: code },
                { $set: {
                    usability_filled_at: now,
                    usability_data: data,
                    completed_at: now
                }}
            );
            const proj = await findOne(projectsDb, { project_name: project });
            return res.status(200).json({
                completion_link: proj?.prolific_completion_link || ""
            });
        } catch (err) {
            console.log("usability error:", err);
            return res.status(500).send("Unknown error");
        }
    }
);

function parsePcLink(link: string | undefined): { pcProject: string, pcParticipantId: string } | null {
    if (!link) return null;
    try {
        const u = new URL(link);
        const project = u.searchParams.get("project");
        const participant = u.searchParams.get("participant");
        if (!project || !participant) return null;
        return { pcProject: project, pcParticipantId: participant.split("-")[0] };
    } catch {
        return null;
    }
}

// Participant info (what to show them)
portalRouter.get("/participant/:project/:code/info", verifyParticipantToken, async (req: ParticipantReq, res: Response) => {
    try {
        const { project, code } = req.params;
        const proj = await findOne(projectsDb, { project_name: project });
        const p = await findOne(participantsDb, { project_name: project, unique_code: code });
        if (!proj || !p) return res.status(404).send("Not found");

        return res.status(200).json({
            project_name: project,
            unique_code: code,
            is_prolific: proj.is_prolific,
            participant_link: p.participant_link,
            participant_id_in_link: p.participant_id_in_link || "",
            // Prolific-only fields:
            prolific_pid: p.prolific_pid || "",
            instructions: proj.instructions || "",
            survey_url: proj.survey_url || "",
            has_pis: proj.has_pis,
            has_consent_template: proj.has_consent_template,
            has_demographic_template: proj.has_demographic_template,
            consent_uploaded: !!p.consent_uploaded_at,
            demographic_uploaded: !!p.demographic_uploaded_at,
            survey_results_filenames: p.survey_results_filenames || [],
            completed: !!p.completed_at
        });
    } catch {
        return res.status(500).send("Unknown error");
    }
});

portalRouter.post(
    "/participant/:project/:code/consent",
    verifyParticipantToken,
    upload.single("file"),
    async (req: ParticipantReq, res: Response) => uploadOneFile(req, res, CONSENT_DIR, "consent")
);

portalRouter.post(
    "/participant/:project/:code/demographic",
    verifyParticipantToken,
    upload.single("file"),
    async (req: ParticipantReq, res: Response) => uploadOneFile(req, res, DEMOGRAPHIC_DIR, "demographic")
);

async function uploadOneFile(req: Request, res: Response, dir: string, kind: "consent" | "demographic") {
    try {
        const { project, code } = req.params;
        const file = (req as any).file;
        if (!file) return res.status(400).send("No file uploaded");
        const ext = extname(file.originalname).toLowerCase();
        if (![".pdf", ".jpg", ".jpeg", ".png"].includes(ext)) {
            return res.status(400).send("Only PDF/JPG/PNG accepted");
        }
        const d = join(dir, project);
        mkdirSync(d, { recursive: true });
        const filename = `${code}${ext}`;
        writeFileSync(join(d, filename), file.buffer);
        const setKey = kind === "consent" ? "consent_uploaded_at" : "demographic_uploaded_at";
        const fnKey = kind === "consent" ? "consent_filename" : "demographic_filename";
        await updateOne(participantsDb, { project_name: project, unique_code: code }, {
            $set: { [setKey]: Date.now(), [fnKey]: filename }
        });
        return res.status(201).send("Uploaded");
    } catch (err) {
        console.log(`${kind} upload error:`, err);
        return res.status(500).send("Unknown error");
    }
}

// Survey results: multiple files, .txt only, no count limit
portalRouter.post(
    "/participant/:project/:code/survey-results",
    verifyParticipantToken,
    upload.array("files", 100),
    async (req: ParticipantReq, res: Response) => {
        try {
            const { project, code } = req.params;
            const files = ((req as any).files || []) as Express.Multer.File[];
            if (!files.length) return res.status(400).send("No files uploaded");
            for (const f of files) {
                if (!f.originalname.toLowerCase().endsWith(".txt")) {
                    return res.status(400).send(`Only .txt files allowed (got ${f.originalname})`);
                }
            }
            const d = join(SURVEY_RESULTS_DIR, project, code);
            mkdirSync(d, { recursive: true });
            const stored: string[] = [];
            for (const f of files) {
                const safe = basename(f.originalname).replace(/[^A-Za-z0-9._-]/g, "_");
                writeFileSync(join(d, safe), f.buffer);
                stored.push(safe);
            }
            // Merge with existing list, dedupe
            const cur = await findOne(participantsDb, { project_name: project, unique_code: code });
            const existing = (cur?.survey_results_filenames || []) as string[];
            const merged = Array.from(new Set([...existing, ...stored]));
            await updateOne(participantsDb, { project_name: project, unique_code: code }, {
                $set: { survey_results_filenames: merged }
            });
            return res.status(201).json({ saved: stored, total: merged.length });
        } catch (err) {
            console.log("survey-results upload error:", err);
            return res.status(500).send("Unknown error");
        }
    }
);

// Mark complete (Prolific finish step)
portalRouter.post(
    "/participant/:project/:code/complete",
    verifyParticipantToken,
    async (req: ParticipantReq, res: Response) => {
        try {
            const { project, code } = req.params;
            const proj = await findOne(projectsDb, { project_name: project });
            const p = await findOne(participantsDb, { project_name: project, unique_code: code });
            if (!proj || !p) return res.status(404).send("Not found");
            if (proj.is_prolific) {
                if (!p.consent_uploaded_at) return res.status(400).send("Consent not uploaded");
                if (!p.demographic_uploaded_at) return res.status(400).send("Demographic not uploaded");
            }
            await updateOne(participantsDb, { project_name: project, unique_code: code }, {
                $set: { completed_at: Date.now() }
            });
            return res.status(200).send("Marked complete");
        } catch {
            return res.status(500).send("Unknown error");
        }
    }
);
