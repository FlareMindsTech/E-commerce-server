import mongoose from "mongoose";

// One size chart, in inches. Products and categories hold a list: the store shows the first usable one.
const measurement = { type: String, trim: true, maxlength: 20, default: "" };

const sizeChartSchema = new mongoose.Schema(
  {
    type: { type: String, trim: true, lowercase: true, maxlength: 30, required: true },
    // Shown on a card under the chart, e.g. modelSize "S", modelHeight "5'2"
    modelSize: measurement,
    modelHeight: measurement,
    measurements: [
      new mongoose.Schema(
        {
          size: { type: String, trim: true, maxlength: 20, required: true },
          bust: measurement,
          waist: measurement,
          hip: measurement,
          length: measurement,
        },
        { _id: false }
      ),
    ],
  },
  { _id: false }
);

export default sizeChartSchema;
