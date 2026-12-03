import express from "express";
import { getAllColors } from "../Controller/Color.js";

const router = express.Router();

// Public read-only endpoint returning active Main Colors ordered by sortOrder
router.get("/", getAllColors);

export default router;
