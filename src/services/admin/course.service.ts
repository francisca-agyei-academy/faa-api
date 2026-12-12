import { db } from "../../lib/db.js";
import { badRequest, conflict, isForeignKeyViolation, isUniqueViolation, notFound } from "../../lib/errors.js";
import { previewLessonImport } from "../../lib/lesson-import.js";
import { logger } from "../../lib/logger.js";
import { parseUpdate } from "../../lib/validation.js";
import { deleteStoredImage, uploadCourseImage } from "../../lib/storage.js";
import {
  courseCreateSchema,
  courseUpdateSchema,
  lessonCreateSchema,
  lessonImportSchema,
  lessonUpdateSchema,
  moduleCreateSchema,
  moduleUpdateSchema,
  moveSchema,
} from "../../types/admin.types.js";

const log = logger.child({ module: "admin.courses" });

const SLUG_TAKEN = "Another course already uses this slug";

async function list() {
  return db.orm.public.Course.orderBy([(c) => c.sortOrder.asc(), (c) => c.createdAt.asc()])
    .include("modules", (modules) => modules.count())
    .all();
}

async function get(id: string) {
  const course = await db.orm.public.Course.where({ id })
    .include("modules", (modules) =>
      modules.orderBy((m) => m.order.asc()).include("lessons", (lessons) => lessons.count()),
    )
    .first();
  if (!course) throw notFound("Course not found");
  return course;
}

async function create(body: unknown, adminId: string) {
  const input = courseCreateSchema.parse(body);
  try {
    const course = await db.orm.public.Course.create(input);
    log.info({ event: "admin.course_created", adminId, courseId: course.id }, "course created");
    return course;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(SLUG_TAKEN);
    throw err;
  }
}

async function update(id: string, body: unknown, adminId: string) {
  const input = parseUpdate(courseUpdateSchema, body);
  try {
    const course = await db.orm.public.Course.where({ id }).update(input);
    if (!course) throw notFound("Course not found");
    log.info({ event: "admin.course_updated", adminId, courseId: id, fields: Object.keys(input) }, "course updated");
    return course;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(SLUG_TAKEN);
    throw err;
  }
}

async function remove(id: string, adminId: string) {
  try {
    const deleted = await db.orm.public.Course.where({ id }).delete();
    if (!deleted) throw notFound("Course not found");
    log.info({ event: "admin.course_deleted", adminId, courseId: id }, "course deleted");
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      throw conflict("Students have bought modules in this course. Unpublish it instead of deleting it.");
    }
    throw err;
  }
}

async function setImage(id: string, file: { buffer: Buffer; mimetype: string }, adminId: string) {
  const existing = await db.orm.public.Course.where({ id }).select("imageUrl").first();
  if (!existing) throw notFound("Course not found");
  const imageUrl = await uploadCourseImage(file, id);
  const course = await db.orm.public.Course.where({ id }).update({ imageUrl });
  await deleteStoredImage(existing.imageUrl);
  log.info({ event: "admin.course_image_set", adminId, courseId: id }, "course image uploaded");
  return course;
}

async function removeImage(id: string, adminId: string) {
  const existing = await db.orm.public.Course.where({ id }).select("imageUrl").first();
  if (!existing) throw notFound("Course not found");
  const course = await db.orm.public.Course.where({ id }).update({ imageUrl: null });
  await deleteStoredImage(existing.imageUrl);
  log.info({ event: "admin.course_image_removed", adminId, courseId: id }, "course image removed");
  return course;
}

async function createModule(courseId: string, body: unknown, adminId: string) {
  const input = moduleCreateSchema.parse(body);
  const course = await db.orm.public.Course.where({ id: courseId }).select("id").first();
  if (!course) throw notFound("Course not found");

  // New modules go to the end of the course.
  const { maxOrder } = await db.orm.public.Module.where({ courseId }).aggregate((a) => ({ maxOrder: a.max("order") }));
  const created = await db.orm.public.Module.create({ ...input, courseId, order: (maxOrder ?? 0) + 1 });
  log.info({ event: "admin.module_created", adminId, courseId, moduleId: created.id }, "module created");
  return created;
}

async function updateModule(id: string, body: unknown, adminId: string) {
  const input = parseUpdate(moduleUpdateSchema, body);
  const updated = await db.orm.public.Module.where({ id }).update(input);
  if (!updated) throw notFound("Module not found");
  log.info({ event: "admin.module_updated", adminId, moduleId: id, fields: Object.keys(input) }, "module updated");
  return updated;
}

async function removeModule(id: string, adminId: string) {
  try {
    const deleted = await db.orm.public.Module.where({ id }).delete();
    if (!deleted) throw notFound("Module not found");
    log.info({ event: "admin.module_deleted", adminId, moduleId: id }, "module deleted");
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      throw conflict("Students have bought this module. Unpublish it instead of deleting it.");
    }
    throw err;
  }
}

/** Swaps a module with its neighbour. (courseId, order) is unique, so it parks one at -1 first. */
async function moveModule(id: string, body: unknown) {
  const { direction } = moveSchema.parse(body);
  return retryOnClash(() => db.transaction(async (tx) => {
    const current = await tx.orm.public.Module.where({ id }).select("id", "courseId", "order").first();
    if (!current) throw notFound("Module not found");

    const neighbour = await tx.orm.public.Module.where({ courseId: current.courseId })
      .where((m) => (direction === "up" ? m.order.lt(current.order) : m.order.gt(current.order)))
      .orderBy((m) => (direction === "up" ? m.order.desc() : m.order.asc()))
      .select("id", "order")
      .first();
    if (!neighbour) return { moved: false };

    await tx.orm.public.Module.where({ id: current.id }).update({ order: -1 });
    await tx.orm.public.Module.where({ id: neighbour.id }).update({ order: current.order });
    await tx.orm.public.Module.where({ id: current.id }).update({ order: neighbour.order });
    return { moved: true };
  }));
}

/* ───────── Lessons ───────── */

async function listLessons(moduleId: string) {
  const module = await db.orm.public.Module.where({ id: moduleId }).select("id", "title").first();
  if (!module) throw notFound("Module not found");
  const lessons = await db.orm.public.Lesson.where({ moduleId })
    .select("id", "order", "title", "body", "updatedAt")
    .orderBy((l) => l.order.asc())
    .all();
  return { module, lessons };
}

async function createLesson(moduleId: string, body: unknown, adminId: string) {
  const input = lessonCreateSchema.parse(body);
  const module = await db.orm.public.Module.where({ id: moduleId }).select("id").first();
  if (!module) throw notFound("Module not found");
  // New lessons go to the end of the module.
  const { maxOrder } = await db.orm.public.Lesson.where({ moduleId }).aggregate((a) => ({ maxOrder: a.max("order") }));
  let created;
  try {
    created = await db.orm.public.Lesson.select("id", "order", "title", "body", "updatedAt").create({
      ...input,
      moduleId,
      order: (maxOrder ?? 0) + 1,
    });
  } catch (err) {
    // Two lessons added at the same moment both picked the same position.
    if (isUniqueViolation(err)) throw conflict("Another lesson was added at the same time. Please try again.");
    throw err;
  }
  log.info({ event: "admin.lesson_created", adminId, moduleId, lessonId: created.id }, "lesson created");
  return created;
}

async function updateLesson(id: string, body: unknown, adminId: string) {
  const input = parseUpdate(lessonUpdateSchema, body);
  const updated = await db.orm.public.Lesson.where({ id }).select("id", "order", "title", "body", "updatedAt").update(input);
  if (!updated) throw notFound("Lesson not found");
  log.info({ event: "admin.lesson_updated", adminId, lessonId: id, fields: Object.keys(input) }, "lesson updated");
  return updated;
}

async function removeLesson(id: string, adminId: string) {
  const deleted = await db.orm.public.Lesson.where({ id }).delete();
  if (!deleted) throw notFound("Lesson not found");
  log.info({ event: "admin.lesson_deleted", adminId, lessonId: id }, "lesson deleted");
}

/** Turns an uploaded Word or PDF file into lesson options to review. Nothing is saved yet. */
async function previewLessonFile(moduleId: string, file: { buffer: Buffer; originalname: string; mimetype: string } | undefined) {
  if (!file) throw badRequest("Choose a Word (.docx) or PDF file to upload.");
  const module = await db.orm.public.Module.where({ id: moduleId }).select("id").first();
  if (!module) throw notFound("Module not found");
  try {
    return await previewLessonImport(file);
  } catch (err) {
    if ((err as Error).message === "UNSUPPORTED") throw badRequest("Upload a Word (.docx) or PDF file. Older .doc files need to be saved as .docx first.");
    log.warn({ err, moduleId, file: file.originalname }, "lesson import: could not read file");
    throw badRequest("This file couldn't be read. Check that it opens in Word or a PDF viewer, then try again.");
  }
}

/** Saves reviewed lessons: after the existing ones, or in place of them. */
async function importLessons(moduleId: string, body: unknown, adminId: string) {
  const { mode, lessons } = lessonImportSchema.parse(body);
  const module = await db.orm.public.Module.where({ id: moduleId }).select("id").first();
  if (!module) throw notFound("Module not found");
  const created = await db.transaction(async (t) => {
    let start = 0;
    if (mode === "replace") {
      // Deleting a lesson also deletes students' progress in it (cascade).
      for (;;) {
        const l = await t.orm.public.Lesson.where({ moduleId }).select("id").first();
        if (!l) break;
        await t.orm.public.Lesson.where({ id: l.id }).delete();
      }
    } else {
      const { maxOrder } = await t.orm.public.Lesson.where({ moduleId }).aggregate((a) => ({ maxOrder: a.max("order") }));
      start = maxOrder ?? 0;
    }
    for (const [i, lesson] of lessons.entries()) {
      await t.orm.public.Lesson.create({ moduleId, order: start + i + 1, title: lesson.title, body: lesson.body });
    }
    return lessons.length;
  });
  log.info({ event: "admin.lessons_imported", adminId, moduleId, mode, count: created }, "lessons imported");
  return { imported: created };
}

/** Swaps a lesson with its neighbour; (moduleId, order) is unique, so it parks one at -1 first. */
async function moveLesson(id: string, body: unknown) {
  const { direction } = moveSchema.parse(body);
  return retryOnClash(() => db.transaction(async (tx) => {
    const current = await tx.orm.public.Lesson.where({ id }).select("id", "moduleId", "order").first();
    if (!current) throw notFound("Lesson not found");
    const neighbour = await tx.orm.public.Lesson.where({ moduleId: current.moduleId })
      .where((l) => (direction === "up" ? l.order.lt(current.order) : l.order.gt(current.order)))
      .orderBy((l) => (direction === "up" ? l.order.desc() : l.order.asc()))
      .select("id", "order")
      .first();
    if (!neighbour) return { moved: false };
    await tx.orm.public.Lesson.where({ id: current.id }).update({ order: -1 });
    await tx.orm.public.Lesson.where({ id: neighbour.id }).update({ order: current.order });
    await tx.orm.public.Lesson.where({ id: current.id }).update({ order: neighbour.order });
    return { moved: true };
  }));
}

/** Two reorders at the same moment can both try the parking spot (-1); that one is refused cleanly. */
async function retryOnClash<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("Someone else is reordering this list. Please try again.");
    throw err;
  }
}

export const adminCourseService = {
  previewLessonFile,
  importLessons,
  listLessons,
  createLesson,
  updateLesson,
  removeLesson,
  moveLesson,
  list,
  get,
  create,
  update,
  remove,
  setImage,
  removeImage,
  createModule,
  updateModule,
  removeModule,
  moveModule,
};
