import express from "express";
import dotenv from "dotenv";
import { VapiClient } from "@vapi-ai/server-sdk";

dotenv.config();
const app = express();
app.use(express.json());

const vapi = new VapiClient({ token: process.env.VAPI_API_KEY });

// health check
app.get("/", (req, res) => res.send("✅ Vapi Bridge Live"));

// webhook for structured output
app.post("/webhook", async (req, res) => {
  console.log("📦 Structured Output:", JSON.stringify(req.body, null, 2));
  res.status(200).json({ received: true });
});

// optional: outbound call with injected context
app.post("/start-call", async (req, res) => {
  try {
    const { company_name, agent_name, business_hours, service_area, services, customer_number } = req.body;

    const call = await vapi.calls.create({
      assistant: {
        assistantId: process.env.VAPI_ASSISTANT_ID,
        variableValues: { company_name, agent_name, business_hours, service_area, services },
      },
      phoneNumberId: process.env.VAPI_PHONE_NUMBER_ID,
      customer: { number: customer_number },
    });

    res.json({ ok: true, callId: call.id });
  } catch (err) {
    console.error("❌ start-call error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(process.env.PORT, () => console.log(`🚀 Server running on port ${process.env.PORT}`));
