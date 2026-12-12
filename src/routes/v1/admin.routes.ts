import { Router } from "express";
import multer from "multer";
import { badRequest } from "../../lib/errors.js";
import { MAX_UPLOAD_BYTES } from "../../lib/storage.js";
import { requireAuth, requireRole } from "../../middleware/auth.middleware.js";
import { adminCourseService as courses } from "../../services/admin/course.service.js";
import { adminOrderService as orders } from "../../services/admin/order.service.js";
import { adminStatsService as stats } from "../../services/admin/stats.service.js";
import { adminStudentService as students } from "../../services/admin/student.service.js";
import { consultationService } from "../../services/consultation.service.js";
import { paymentService } from "../../services/payment.service.js";

const router = Router();

// Every admin route needs a logged-in ADMIN; the role is read from the database on each request.
router.use(requireAuth, requireRole("ADMIN"));

const adminId = (req: Express.Request) => req.auth!.userId;

// Kept in memory only long enough to resize and send to R2.
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });
// Word or PDF course content, turned into lessons (up to 15 MB).
const documentUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });

router.get("/stats", async (_req, res) => {
  res.json(await stats.overview());
});

// Courses and modules
router.get("/courses", async (_req, res) => {
  res.json({ courses: await courses.list() });
});
router.post("/courses", async (req, res) => {
  res.status(201).json({ course: await courses.create(req.body, adminId(req)) });
});
router.get("/courses/:id", async (req, res) => {
  res.json({ course: await courses.get(req.params.id) });
});
router.patch("/courses/:id", async (req, res) => {
  res.json({ course: await courses.update(req.params.id, req.body, adminId(req)) });
});
router.delete("/courses/:id", async (req, res) => {
  await courses.remove(req.params.id, adminId(req));
  res.status(204).end();
});
// Course photo: multipart/form-data with a single "image" field, stored in Cloudflare R2.
router.post("/courses/:id/image", imageUpload.single("image"), async (req, res) => {
  if (!req.file) throw badRequest("Choose an image to upload");
  res.json({ course: await courses.setImage(String(req.params.id), req.file, adminId(req)) });
});
router.delete("/courses/:id/image", async (req, res) => {
  res.json({ course: await courses.removeImage(req.params.id, adminId(req)) });
});
router.post("/courses/:id/modules", async (req, res) => {
  res.status(201).json({ module: await courses.createModule(req.params.id, req.body, adminId(req)) });
});
router.patch("/modules/:id", async (req, res) => {
  res.json({ module: await courses.updateModule(req.params.id, req.body, adminId(req)) });
});
router.delete("/modules/:id", async (req, res) => {
  await courses.removeModule(req.params.id, adminId(req));
  res.status(204).end();
});
router.post("/modules/:id/move", async (req, res) => {
  res.json(await courses.moveModule(req.params.id, req.body));
});

// Lessons
router.post("/modules/:id/lessons/import/preview", documentUpload.single("file"), async (req, res) => {
  res.json(await courses.previewLessonFile(String(req.params.id), req.file));
});
router.post("/modules/:id/lessons/import", async (req, res) => {
  res.status(201).json(await courses.importLessons(req.params.id, req.body, adminId(req)));
});
router.get("/modules/:id/lessons", async (req, res) => {
  res.json(await courses.listLessons(req.params.id));
});
router.post("/modules/:id/lessons", async (req, res) => {
  res.status(201).json({ lesson: await courses.createLesson(req.params.id, req.body, adminId(req)) });
});
router.patch("/lessons/:id", async (req, res) => {
  res.json({ lesson: await courses.updateLesson(req.params.id, req.body, adminId(req)) });
});
router.delete("/lessons/:id", async (req, res) => {
  await courses.removeLesson(req.params.id, adminId(req));
  res.status(204).end();
});
router.post("/lessons/:id/move", async (req, res) => {
  res.json(await courses.moveLesson(req.params.id, req.body));
});

// Consultations
router.get("/consultations/slots", async (req, res) => {
  res.json({ slots: await consultationService.adminListSlots(req.query) });
});
router.post("/consultations/slots", async (req, res) => {
  res.status(201).json({ slots: await consultationService.adminCreateSlots(req.body, adminId(req)) });
});
router.patch("/consultations/slots/:id", async (req, res) => {
  res.json({ slot: await consultationService.adminUpdateSlot(req.params.id, req.body, adminId(req)) });
});
router.delete("/consultations/slots/:id", async (req, res) => {
  await consultationService.adminDeleteSlot(req.params.id, adminId(req));
  res.status(204).end();
});
router.post("/consultations/bookings/:id/cancel", async (req, res) => {
  await consultationService.adminCancelBooking(req.params.id, req.body, adminId(req));
  res.status(204).end();
});

// Students
router.get("/students", async (req, res) => {
  res.json(await students.list(req.query));
});
router.post("/students", async (req, res) => {
  res.status(201).json(await students.create(req.body, adminId(req)));
});
router.get("/students/:id", async (req, res) => {
  res.json({ student: await students.get(req.params.id) });
});
// Record a purchase for a student: one module or a whole course, paid offline or free.
router.post("/students/:id/orders", async (req, res) => {
  res.status(201).json({ order: await paymentService.recordManualOrder(adminId(req), req.params.id, req.body) });
});
router.delete("/students/:id/purchases/:purchaseId", async (req, res) => {
  await students.removePurchase(req.params.id, req.params.purchaseId, adminId(req));
  res.status(204).end();
});
router.patch("/students/:id", async (req, res) => {
  res.json({ student: await students.update(req.params.id, req.body, adminId(req)) });
});

// Orders
router.get("/orders", async (req, res) => {
  res.json(await orders.list(req.query));
});
router.get("/orders/:id", async (req, res) => {
  res.json({ order: await orders.get(req.params.id) });
});

export default router;
