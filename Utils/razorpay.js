import Razorpay from "razorpay";
import dotenv from "dotenv";

dotenv.config();

const keyId = process.env.RAZORPAY_KEY_ID;
const keySecret = process.env.RAZORPAY_KEY_SECRET;

if (!keyId || !keySecret) {
  if (process.env.NODE_ENV !== "test") {
    console.warn(
      "⚠️ Razorpay keys missing! Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env"
    );
  }
}

export const isRazorpayConfigured = () => Boolean(keyId && keySecret);
export const isRazorpayTestMode = () =>
  typeof keyId === "string" && keyId.startsWith("rzp_test_");

const razorpayInstance =
  keyId && keySecret
    ? new Razorpay({
        key_id: keyId,
        key_secret: keySecret,
      })
    : {
        orders: {
          create: async () => {
            throw new Error("Razorpay is not configured");
          },
        },
        payments: {
          refund: async () => {
            throw new Error("Razorpay is not configured");
          },
          fetch: async () => {
            throw new Error("Razorpay is not configured");
          },
        },
      };

export default razorpayInstance;
