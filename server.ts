import express from "express";
import path from "path";
import multer from "multer";
import mammoth from "mammoth";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";

dotenv.config();

const app = express();
const PORT = 3000;

// Setup multer in-memory storage for handling file uploads safely
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB limit
});

// Initialize Gemini Client
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    }
  }
});

// Configure standard express middleware
app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

// Define structured response schema for Gemini
const agendaSchema = {
  type: Type.OBJECT,
  properties: {
    title: {
      type: Type.STRING,
      description: "A concise and professional title for the meeting agenda."
    },
    overallSummary: {
      type: Type.STRING,
      description: "A high-level summary of the meeting's main purpose and objectives, derived from the document."
    },
    duration: {
      type: Type.INTEGER,
      description: "The total duration of the meeting in minutes. This must match the requested duration."
    },
    topics: {
      type: Type.ARRAY,
      description: "The chronologically ordered list of agenda topics.",
      items: {
        type: Type.OBJECT,
        properties: {
          title: {
            type: Type.STRING,
            description: "Title of this agenda topic (e.g. 'Project Review', 'Technical Deep-Dive', 'Open Floor Q&A')."
          },
          summary: {
            type: Type.STRING,
            description: "A brief, clear summary of what will be discussed or presented in this topic."
          },
          duration: {
            type: Type.INTEGER,
            description: "The time allocated to this topic in minutes. The sum of all topic durations must equal the total meeting duration."
          },
          stakeholders: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "The key stakeholders, presenters, or facilitators responsible for or critical to this section."
          },
          keyDeliverable: {
            type: Type.STRING,
            description: "The expected outcome, decision, or deliverable of this section (e.g., 'Approve roadmap', 'Determine action owners')."
          },
          pointsToCover: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "Sub-points, questions, or specific agenda items to address within this block."
          }
        },
        required: ["title", "summary", "duration", "stakeholders", "keyDeliverable", "pointsToCover"]
      }
    },
    stakeholders: {
      type: Type.ARRAY,
      description: "All unique key stakeholders or teams identified in the document with their relevance/role in this meeting.",
      items: {
        type: Type.OBJECT,
        properties: {
          name: {
            type: Type.STRING,
            description: "Name of the person, team, or department."
          },
          role: {
            type: Type.STRING,
            description: "A brief description of their role or stake in this meeting."
          }
        },
        required: ["name", "role"]
      }
    },
    actionItems: {
      type: Type.ARRAY,
      description: "Extracted pending tasks or suggested next steps to resolve or track, based on the document contents.",
      items: {
        type: Type.OBJECT,
        properties: {
          task: {
            type: Type.STRING,
            description: "The description of the action item or task."
          },
          assignee: {
            type: Type.STRING,
            description: "The suggested person, role, or team to assign this to, based on the text."
          }
        },
        required: ["task", "assignee"]
      }
    }
  },
  required: ["title", "overallSummary", "duration", "topics", "stakeholders", "actionItems"]
};

// API Endpoint to generate agenda
app.post("/api/generate-agenda", upload.single("file"), async (req, res) => {
  try {
    let documentText = "";
    let fileName = "";

    // 1. Extract content from request
    if (req.file) {
      fileName = req.file.originalname;
      const fileExt = path.extname(fileName).toLowerCase();

      if (fileExt === ".docx") {
        // Parse DOCX via mammoth
        const result = await mammoth.extractRawText({ buffer: req.file.buffer });
        documentText = result.value;
      } else {
        // Assume text-based files (markdown, txt, etc.)
        documentText = req.file.buffer.toString("utf-8");
      }
    } else if (req.body.text) {
      documentText = req.body.text;
    }

    const totalTimeInput = parseInt(req.body.totalTime || "60", 10);
    const customDirectives = req.body.customDirectives || "";

    if (!documentText || documentText.trim().length === 0) {
      return res.status(400).json({ error: "No document content or file provided. Please write or upload a document." });
    }

    // 2. Build Gemini prompt
    const prompt = `You are an expert meeting facilitator and corporate secretary. Your task is to analyze the provided source document and craft a highly effective, logical, and fully time-boxed meeting agenda of exactly ${totalTimeInput} minutes.

Source Document content:
---
${documentText}
---

Additional facilitator notes / custom user directives to incorporate:
${customDirectives}

CRITICAL INSTRUCTIONS FOR TIME ALLOCATION:
1. The sum of "duration" for all topics in the "topics" array MUST equal exactly ${totalTimeInput} minutes.
2. Distribute the minutes dynamically and logically depending on the complexity of the section (e.g. key planning takes more time than introduction).
3. Ensure to identify or suggest realistic presenters and deliverables for each topic block based on the source text.
4. Extract relevant stakeholders and action items directly or logically extrapolate them if not explicitly stated in the source.
5. Do not leave the durations as empty or uncalculated. Write actual integers.`;

    // 3. Request Gemini API
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: agendaSchema,
        temperature: 0.2, // Low temperature for factual structures
      }
    });

    const textOutput = response.text;
    if (!textOutput) {
      throw new Error("Received empty response from Gemini API");
    }

    // Parse output JSON
    const parsedAgenda = JSON.parse(textOutput.trim());

    // Double check sum matches totalTimeInput; if not, adjust the last non-intro item to balance
    let sum = 0;
    if (parsedAgenda.topics && Array.isArray(parsedAgenda.topics)) {
      parsedAgenda.topics.forEach((topic: any) => {
        sum += (typeof topic.duration === "number" ? topic.duration : parseInt(topic.duration, 10)) || 0;
      });

      if (sum !== totalTimeInput && parsedAgenda.topics.length > 0) {
        const diff = totalTimeInput - sum;
        // Adjust the last topic to match the requested duration exactly
        const lastIndex = parsedAgenda.topics.length - 1;
        parsedAgenda.topics[lastIndex].duration = Math.max(1, (parsedAgenda.topics[lastIndex].duration || 0) + diff);
        parsedAgenda.duration = totalTimeInput;
      }
    }

    return res.json({ agenda: parsedAgenda });
  } catch (error: any) {
    console.error("Error generating agenda:", error);
    return res.status(500).json({
      error: "Failed to generate meeting agenda.",
      details: error.message || error
    });
  }
});

// Setup development dev server or production hosting
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    // Development Mode
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
    console.log("Vite development server mounted.");
  } else {
    // Production Mode
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
    console.log("Production static files mounted.");
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
