import { Router } from "express";
import { bearerToken, requireAuth, requireVerifiedEmail } from "../../middleware/auth.middleware.js";
import { authenticate } from "../../services/auth.service.js";
import { consultationService } from "../../services/consultation.service.js";

const router = Router();

// Bookable times. Public; a logged-in student also sees a time they're in the middle of paying for.
router.get("/slots", async (req, res) => {
  let userId: string | null = null;
  const token = bearerToken(req);
  if (token) {
    try {
      userId = (await authenticate(token)).userId;
    } catch {
      // An expired token just means the public view.
    }
  }
  res.json({ slots: await consultationService.openSlots(userId) });
});

// Book a time: free ones are confirmed at once, paid ones return Paystack's payment page.
router.post("/book", requireAuth, requireVerifiedEmail, async (req, res) => {
  res.status(201).json(await consultationService.book(req.auth!.userId, req.body));
});

export default router;
