import express from "express";
import http from "http";
import path from "path";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";
import nodemailer, { Transporter } from "nodemailer";

import fs from "fs";
import crypto from "crypto";

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "15mb" }));

// Permitir peticiones CORS hacia /api/* cuando un frontend estático (ej. GitHub Pages) apunte a este backend
app.use("/api", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

const DATA_DIR = path.join(process.cwd(), "data");
const TEMPLATE_CONFIG_FILE = path.join(DATA_DIR, "company_template.json");
const USER_STATES_FILE = path.join(DATA_DIR, "user_states.json");
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "ats-seguridad-laboral";
const FIREBASE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

if (!fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) {
    console.error("Error creating data directory:", e);
  }
}

// Atomic JSON write to avoid file corruption during concurrent requests or restarts
function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmpPath, filePath);
}

// Strip prototype-pollution keys before storing arbitrary JSON objects
function sanitizePlainJson<T>(value: T): T {
  const raw = JSON.stringify(value);
  return JSON.parse(raw, (key, val) => {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return undefined;
    }
    return val;
  });
}

// Cached Google X.509 public certs for cryptographic verification of Firebase ID tokens
let cachedFirebaseCerts: Record<string, string> | null = null;
let cachedFirebaseCertsExpiresAt = 0;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedFirebaseCerts && now < cachedFirebaseCertsExpiresAt) {
    return cachedFirebaseCerts;
  }
  const res = await fetch(FIREBASE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Unable to fetch Firebase public keys (${res.status})`);
  }
  const certs = (await res.json()) as Record<string, string>;
  const cacheControl = res.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Math.max(60, parseInt(maxAgeMatch[1], 10)) * 1000 : 3600 * 1000;
  cachedFirebaseCerts = certs;
  cachedFirebaseCertsExpiresAt = now + ttlMs;
  return certs;
}

function decodeBase64Url(segment: string): Buffer {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, "base64");
}

async function verifyFirebaseIdToken(
  authHeader?: string
): Promise<{ uid: string; email?: string } | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  try {
    const [headerB64, payloadB64, signatureB64] = parts;
    const header = JSON.parse(decodeBase64Url(headerB64).toString("utf-8"));
    const payload = JSON.parse(decodeBase64Url(payloadB64).toString("utf-8"));

    if (header?.alg !== "RS256" || typeof header?.kid !== "string") {
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expectedIss = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
    if (
      payload?.aud !== FIREBASE_PROJECT_ID ||
      payload?.iss !== expectedIss ||
      typeof payload?.sub !== "string" ||
      !payload.sub.trim() ||
      payload.sub.length > 128 ||
      typeof payload?.exp !== "number" ||
      payload.exp <= nowSec ||
      typeof payload?.iat !== "number" ||
      payload.iat > nowSec + 300
    ) {
      return null;
    }

    const certs = await getFirebasePublicCerts();
    const cert = Object.prototype.hasOwnProperty.call(certs, header.kid) ? certs[header.kid] : null;
    if (!cert) return null;

    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const isValidSignature = verifier.verify(cert, decodeBase64Url(signatureB64));
    if (!isValidSignature) return null;

    return {
      uid: payload.sub.trim(),
      email: typeof payload.email === "string" ? payload.email : undefined,
    };
  } catch (err) {
    console.warn("Firebase token verification failed:", err);
    return null;
  }
}

function readUserStatesStore(): Record<string, any> {
  const store: Record<string, any> = Object.create(null);
  if (!fs.existsSync(USER_STATES_FILE)) {
    return store;
  }
  try {
    const raw = fs.readFileSync(USER_STATES_FILE, "utf-8");
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (k !== "__proto__" && k !== "constructor" && k !== "prototype") {
          store[k] = v;
        }
      }
    }
  } catch (err) {
    console.error("Error reading user_states.json:", err);
  }
  return store;
}

// Global persistent template endpoints so shared links always show the official logo
app.get("/api/company-config", (req, res) => {
  try {
    if (fs.existsSync(TEMPLATE_CONFIG_FILE)) {
      const raw = fs.readFileSync(TEMPLATE_CONFIG_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      return res.json({ success: true, empresa: parsed });
    }
    return res.json({ success: true, empresa: null });
  } catch (error: any) {
    console.error("Error reading company config:", error);
    return res.status(500).json({ error: "Failed to read company configuration" });
  }
});

app.post("/api/company-config", (req, res) => {
  try {
    const { nombreEmpresa, nit, logoUrl, codigoFormato, version, vigencia } = req.body || {};

    if (!nombreEmpresa && !logoUrl) {
      return res.status(400).json({ error: "Configuración inválida" });
    }

    const currentConfig = {
      nombreEmpresa: nombreEmpresa || "DCM",
      nit: nit || "900.852.147-3",
      logoUrl: logoUrl || "",
      codigoFormato: codigoFormato || "F-SST-045",
      version: version || "01",
      vigencia: vigencia || "02/09/2026",
      updatedAt: new Date().toISOString(),
    };

    writeJsonAtomic(TEMPLATE_CONFIG_FILE, currentConfig);
    console.log(`[Template Server] Global template and logo updated for: ${currentConfig.nombreEmpresa} (Código: ${currentConfig.codigoFormato})`);

    return res.json({
      success: true,
      empresa: currentConfig,
      message: "Plantilla oficial y logotipo guardados globalmente en el servidor para todos los enlaces compartidos.",
    });
  } catch (error: any) {
    console.error("Error saving company config:", error);
    return res.status(500).json({ error: "Failed to save company configuration" });
  }
});

// Contextual high-standard ATS generator tailored to the specific task
function generateFallbackATS(
  tareaGeneral: string,
  tipoTrabajo?: string,
  detalleLabor?: string,
  altura?: string,
  personal?: Array<{ nombre: string; cargo: string }>
) {
  const defaultWorkers = personal && personal.length > 0
    ? personal.map((p) => `${p.nombre} (${p.cargo || "Ejecutor"})`)
    : ["Técnico Ejecutor 1", "Técnico Ejecutor 2", "Supervisor SST"];

  const getWorker = (idx: number) => defaultWorkers[idx % defaultWorkers.length];

  const task = (tareaGeneral || "Mantenimiento general").trim();
  const taskLower = task.toLowerCase();

  // Detección rigurosa de altura: si la labor NO menciona ni implica alturas, debe ser Nivel de piso
  const heightMatch = task.match(/(\d+(\.\d+)?)\s*(m|mts|metros)\b/i);
  const isRoof = taskLower.includes("cubiert") || taskLower.includes("teja") || taskLower.includes("techo") || taskLower.includes("asbesto") || taskLower.includes("zinc");
  const isCleaningFacade = taskLower.includes("fachada") || taskLower.includes("silleta") || taskLower.includes("ventanales exteriores");
  const isHotWork = taskLower.includes("soldad") || taskLower.includes("caliente") || taskLower.includes("corte") || taskLower.includes("esmeril") || taskLower.includes("oxicorte");
  const isElectric = taskLower.includes("electr") || taskLower.includes("luminari") || taskLower.includes("cable") || taskLower.includes("transformador") || taskLower.includes("tablero");
  const isConfined = taskLower.includes("confinad") || taskLower.includes("tanque") || taskLower.includes("alcantarill") || taskLower.includes("silo");

  const isHeight = isRoof || isCleaningFacade || taskLower.includes("altur") || taskLower.includes("poste") || taskLower.includes("torre") || taskLower.includes("andamio") || taskLower.includes("elevador") || Boolean(heightMatch);

  let deducedAltura = "N/A - Nivel de piso";
  if (altura && altura.trim()) {
    deducedAltura = altura.trim();
  } else if (heightMatch) {
    deducedAltura = `${heightMatch[1]} MTS`;
  } else if (isHeight) {
    deducedAltura = isRoof ? "8 MTS" : isCleaningFacade ? "12 MTS" : "4.5 MTS";
  }

  let deducedTipoTrabajo = tipoTrabajo || "";
  if (!deducedTipoTrabajo) {
    if (isRoof) deducedTipoTrabajo = "Trabajo en Alturas / Cubiertas";
    else if (isCleaningFacade) deducedTipoTrabajo = "Trabajo en Alturas / Limpieza de Fachadas";
    else if (isHotWork) deducedTipoTrabajo = isHeight ? "Trabajo en Caliente y Alturas" : "Trabajo en Caliente / Soldadura";
    else if (isElectric) deducedTipoTrabajo = isHeight ? "Mantenimiento Eléctrico en Alturas" : "Mantenimiento Eléctrico a Nivel de Piso";
    else if (isConfined) deducedTipoTrabajo = "Trabajo en Espacios Confinados";
    else deducedTipoTrabajo = isHeight ? "Trabajo en Alturas" : "Trabajo a Nivel de Piso / Locativo";
  }

  const deducedDetalleLabor = detalleLabor || `Procedimiento técnico especializado para la ejecución de: ${task}, aplicando controles preventivos, protectivos y reactivos acordes con la normatividad SST.`;
  const deducedObservaciones = isHeight
    ? "Verificar certificación vigente en alturas (Res. 4272/2021). Inspección diaria de sistemas de protección contra caídas y suspender en caso de lluvia o viento superior a 30 km/h."
    : "Labor a nivel de piso. Mantener orden y aseo continuo, despeje de áreas de tránsito, técnica ergonómica adecuada de levantamiento y uso de EPP básico obligatorio.";

  const heightText = isHeight ? ` (${deducedAltura})` : " a nivel de piso";

  let customPasos = [];

  if (isRoof) {
    customPasos = [
      {
        numero: 1,
        paso: `Socialización del ATS, verificación de aptitud médica y análisis de condiciones meteorológicas para labor en cubierta${heightText}.`,
        riesgo: "Falta de claridad en procedimientos, descompensación médica, ráfagas de viento o lluvia.",
        controles: "Preventivo: Divulgación de riesgos. Protectivo: Verificación médica y EPP. Reactivo: Suspensión inmediata por lluvia o vientos mayores a 30 km/h.",
        responsable: getWorker(0),
      },
      {
        numero: 2,
        paso: "Demarcación perimetral y señalización en el suelo bajo el radio de caída de la cubierta.",
        riesgo: "Paso de personas ajenas, caída de tejas rotas o fragmentos hacia transeúntes.",
        controles: "Preventivo: Cinta de peligro y conos. Protectivo: Delimitación física. Reactivo: Asignación de vigía de seguridad en tierra.",
        responsable: getWorker(1),
      },
      {
        numero: 3,
        paso: "Inspección preoperacional de arnés de cuerpo completo, eslingas en Y con absorbedor de impacto y líneas de vida horizontales.",
        riesgo: "Equipos con desgaste, costuras rotas o ganchos defectuosos.",
        controles: "Preventivo: Checklist preoperacional riguroso. Protectivo: Descarte de elementos averiados. Reactivo: Reporte al supervisor SST.",
        responsable: getWorker(0),
      },
      {
        numero: 4,
        paso: "Ascenso por escalera certificada asegurada e instalación / aseguramiento a línea de vida horizontal fija en cumbrera.",
        riesgo: "Caída de altura en el ascenso, resbalamiento de la escalera.",
        controles: "Preventivo: Amarre superior e inferior de la escalera. Protectivo: Mantener 3 puntos de apoyo. Reactivo: Anclaje inmediato al 100% a la línea de vida.",
        responsable: getWorker(2),
      },
      {
        numero: 5,
        paso: "Colocación de tableros o tablones de repartición de carga (pasarelas) sobre las vigas de la estructura.",
        riesgo: "Ruptura de tejas frágiles (asbesto o policarbonato) y caída al vacío dentro de la nave.",
        controles: "Preventivo: Prohibido pisar directamente sobre las tejas. Protectivo: Desplazarse exclusivamente sobre tablones apoyados en cerchas. Reactivo: Arnés conectado.",
        responsable: getWorker(0),
      },
      {
        numero: 6,
        paso: `Ejecución de la labor específica: ${task} (desmonte cuidadoso de tejas deterioradas y retiro de fijaciones).`,
        riesgo: "Cortes por filos de tejas, caída de herramientas o tornillos, sobreesfuerzo de cintura.",
        controles: "Preventivo: Amarre de herramientas con cordines de seguridad. Protectivo: Guantes anticorte. Reactivo: Botiquín de primeros auxilios.",
        responsable: getWorker(1),
      },
      {
        numero: 7,
        paso: "Izaje controlado de tejas y materiales nuevos mediante sistema de polipasto o cuerda guía con freno.",
        riesgo: "Desprendimiento de carga en suspensión, sobreesfuerzo del personal al halar.",
        controles: "Preventivo: Aseguramiento de tejas con eslingas sintéticas. Protectivo: Zona de izaje despejada. Reactivo: Parada de maniobra.",
        responsable: getWorker(0),
      },
      {
        numero: 8,
        paso: "Instalación, ajuste de ganchos de fijación y sellado hermético de los nuevos elementos de cubierta.",
        riesgo: "Inhalación de vapores de masillas/sellantes, pellizcos mecánicos con taladros o atornilladores.",
        controles: "Preventivo: Control de torque en atornillador. Protectivo: Gafas de seguridad y protección respiratoria. Reactivo: Primeros auxilios.",
        responsable: getWorker(1),
      },
      {
        numero: 9,
        paso: "Descenso de tejas retiradas, herramientas y retiro paulatino de los tablones de repartición.",
        riesgo: "Caída de materiales de desecho, tropiezos con cables de extensión.",
        controles: "Preventivo: Bajar escombros en baldes mediante cuerda guiada; prohibido arrojar materiales. Protectivo: Delimitación en tierra. Reactivo: Vigía alerta.",
        responsable: getWorker(0),
      },
      {
        numero: 10,
        paso: "Descenso seguro del personal, recolección de señalización, orden y aseo 5S y firma de cierre formal del permiso ATS.",
        riesgo: "Descenso apresurado, desatención al desconectarse del anclaje.",
        controles: "Preventivo: Desconexión progresiva conservando anclaje hasta pisar tierra firme. Protectivo: Entrega del área limpia. Reactivo: Firma con supervisor SST.",
        responsable: getWorker(2),
      },
    ];
  } else if (!isHeight) {
    // 10 PASOS ESTRICTAMENTE A NIVEL DE PISO (Sin inventar alturas ni arneses)
    customPasos = [
      {
        numero: 1,
        paso: `Socialización del ATS, verificación de condiciones de salud y charla de seguridad de 5 minutos para: ${task}.`,
        riesgo: "Desconocimiento del procedimiento seguro, desatención, descompensación física.",
        controles: "Preventivo: Lectura conjunta del ATS antes de iniciar la actividad. Protectivo: Verificación del uso correcto del EPP básico. Reactivo: Atención médica básica.",
        responsable: getWorker(0),
      },
      {
        numero: 2,
        paso: `Inspección del entorno a nivel de piso, despeje de obstáculos y delimitación del área de trabajo para ${task}.`,
        riesgo: "Tránsito peatonal no autorizado, colisiones con personal ajeno a la labor.",
        controles: "Preventivo: Instalación de conos de seguridad y cinta de precaución. Protectivo: Carteles de 'Área en Mantenimiento'. Reactivo: Despeje del área ante imprevistos.",
        responsable: getWorker(1),
      },
      {
        numero: 3,
        paso: "Inspección preoperacional de herramientas manuales, eléctricas y Elementos de Protección Personal (EPP).",
        riesgo: "Fallas mecánicas en herramientas, cables eléctricos desgastados, EPP deteriorado.",
        controles: "Preventivo: Diligenciamiento de lista de chequeo preoperacional. Protectivo: Retiro inmediato de herramientas no conformes. Reactivo: Reemplazo por herramienta certificada.",
        responsable: getWorker(0),
      },
      {
        numero: 4,
        paso: "Verificación de la superficie del suelo (ausencia de humedad excesiva, derrames de grasa o desniveles).",
        riesgo: "Caídas al mismo nivel, resbalones, tropiezos con cables en el piso.",
        controles: "Preventivo: Secado y limpieza previa de la superficie de trabajo. Protectivo: Uso obligatorio de calzado de seguridad con suela antideslizante. Reactivo: Botiquín Tipo A en sitio.",
        responsable: getWorker(2),
      },
      {
        numero: 5,
        paso: `Alistamiento y traslado manual seguro de materiales e insumos requeridos para ${task}.`,
        riesgo: "Sobreesfuerzos lumbares, posturas forzadas por levantamiento inadecuado de cargas.",
        controles: "Preventivo: Levantamiento de cargas flexionando piernas y manteniendo espalda recta; ayuda compartida para pesos mayores a 25 kg. Protectivo: Faja ergonómica y guantes. Reactivo: Pausas activas.",
        responsable: getWorker(0),
      },
      {
        numero: 6,
        paso: `Ejecución técnica principal: ${task}, manteniendo posturas ergonómicas y concentración constante.`,
        riesgo: "Golpes, cortes en manos, atrapamientos mecánicos o salpicaduras hacia la vista.",
        controles: "Preventivo: Mantener manos fuera de puntos de pellizco y utilizar herramientas adecuadas. Protectivo: Guantes de protección mecánica y gafas de seguridad selladas. Reactivo: Lavado ocular y primeros auxilios.",
        responsable: getWorker(1),
      },
      {
        numero: 7,
        paso: "Supervisión continua de la actividad, verificación de calidad operativa y comunicación permanente.",
        riesgo: "Exceso de confianza, omisión de controles preventivos en el desarrollo de la labor.",
        controles: "Preventivo: Monitoreo constante del procedimiento por parte del vigía o supervisor. Protectivo: Mantener delimitación activa. Reactivo: Suspensión preventiva ante condiciones inseguras.",
        responsable: getWorker(2),
      },
      {
        numero: 8,
        paso: "Pruebas técnicas de funcionamiento o verificación final del trabajo ejecutado a nivel de piso.",
        riesgo: "Fallas técnicas, contactos imprevistos con partes en movimiento.",
        controles: "Preventivo: Verificación paso a paso conforme a manual de fabricante. Protectivo: Guardas de seguridad instaladas. Reactivo: Parada de emergencia manual.",
        responsable: getWorker(0),
      },
      {
        numero: 9,
        paso: "Desconexión segura de equipos, recolección clasificada de herramientas e insumos sobrantes.",
        riesgo: "Tropiezos con extensiones eléctricas o mangueras en el suelo, desorden.",
        controles: "Preventivo: Enrollado inmediato de cables y guardado de herramientas en sus cajas portaherramientas. Protectivo: Guantes de protección. Reactivo: Reporte de novedades.",
        responsable: getWorker(1),
      },
      {
        numero: 10,
        paso: "Limpieza integral del área (5S), segregación de residuos, retiro de señalización y firma de cierre formal del permiso ATS.",
        riesgo: "Residuos abandonados que generen riesgos locativos para terceros, falta de trazabilidad documental.",
        controles: "Preventivo: Disposición de residuos en canecas según código de colores. Protectivo: Orden y aseo total. Reactivo: Firma conjunta de entrega y cierre formal con el Supervisor SST.",
        responsable: getWorker(2),
      },
    ];
  } else {
    // 10 PASOS PARA LABORES CON ALTURA REAL
    customPasos = [
      {
        numero: 1,
        paso: `Inspección preliminar del sitio de trabajo${heightText}, verificación de condiciones meteorológicas y socialización del ATS para: ${task}.`,
        riesgo: "Desconocimiento de riesgos específicos de la tarea, condiciones atmosféricas adversas (lluvia, vientos).",
        controles: "Preventivo: Charla de 5 minutos previa. Protectivo: Firma obligatoria del ATS por todo el personal. Reactivo: Suspensión inmediata en caso de tormenta.",
        responsable: getWorker(0),
      },
      {
        numero: 2,
        paso: `Delimitación perimetral del área de influencia de ${task} mediante cinta de señalización y conos reflectivos.`,
        riesgo: "Ingreso de personal no autorizado al área de maniobras, colisiones y golpes.",
        controles: "Preventivo: Cerramiento físico visible a distancia prudente. Protectivo: Conos y carteles de peligro. Reactivo: Despeje inmediato del área.",
        responsable: getWorker(1),
      },
      {
        numero: 3,
        paso: "Inspección preoperacional de Elementos de Protección Personal (EPP), arnés de cuerpo completo, eslingas y herramientas.",
        riesgo: "Fallas estructurales de arneses por desgaste, ganchos trabados o herramientas en mal estado.",
        controles: "Preventivo: Lista de chequeo preoperacional diaria de alturas. Protectivo: Rechazo inmediato de equipos no certificados. Reactivo: Reporte al supervisor.",
        responsable: getWorker(0),
      },
      {
        numero: 4,
        paso: "Verificación del punto de anclaje certificado (mínimo 5.000 lbf por persona) e instalación del conector o línea de vida.",
        riesgo: "Fallo o desprendimiento del anclaje, caída a diferente nivel durante la instalación.",
        controles: "Preventivo: Uso exclusivo de anclaje estructural certificado. Protectivo: Línea de vida vertical con arrestador. Reactivo: Plan de rescate en sitio.",
        responsable: getWorker(2),
      },
      {
        numero: 5,
        paso: "Ascenso seguro hacia el punto de operación manteniendo en todo momento tres puntos de apoyo continuos.",
        riesgo: "Pérdida de agarre, resbalón en peldaños, fatiga muscular prematura.",
        controles: "Preventivo: Conservar técnica de 3 puntos; prohibido subir herramientas en las manos. Protectivo: Arrestador de caídas conectado. Reactivo: Freno automático.",
        responsable: getWorker(0),
      },
      {
        numero: 6,
        paso: `Posicionamiento en el punto de trabajo a ${deducedAltura} e inicio de la labor técnica: ${task}, asegurando 100% de amarre continuo.`,
        riesgo: "Desconexión involuntaria, balanceo o caída pendular, posturas forzadas.",
        controles: "Preventivo: Doble eslinga en Y conectada alternadamente. Protectivo: Eslinga de posicionamiento ajustada. Reactivo: Absorbedor de impacto.",
        responsable: getWorker(1),
      },
      {
        numero: 7,
        paso: `Manipulación cuidadosa de herramientas y materiales para la ejecución de ${task}, asegurados contra caídas.`,
        riesgo: "Caída de objetos a nivel inferior que puedan lesionar al personal de apoyo o terceros.",
        controles: "Preventivo: Amarre obligatorio de herramientas con cordines elásticos (drop prevention). Protectivo: Baldes con cremallera para izaje. Reactivo: Alerta audible por vigía.",
        responsable: getWorker(0),
      },
      {
        numero: 8,
        paso: "Supervisión continua del procedimiento en alturas, control de viento y comunicación radial permanente.",
        riesgo: "Exceso de confianza, cambio repentino de condiciones climáticas.",
        controles: "Preventivo: Vigía de seguridad permanente en tierra con radio bidireccional. Protectivo: Casco con barbuquejo de 3 puntos. Reactivo: Protocolo de evacuación rápida.",
        responsable: getWorker(2),
      },
      {
        numero: 9,
        paso: "Descenso ordenado y controlado de materiales y herramientas, seguido por el descenso seguro del personal técnico.",
        riesgo: "Caída de carga durante el desmonte, precipitación por descenso apresurado.",
        controles: "Preventivo: Bajar primero los materiales con cuerda guía; descender con calma conservando el freno conectado. Protectivo: Arnés dorsal activo. Reactivo: Freno de seguridad.",
        responsable: getWorker(0),
      },
      {
        numero: 10,
        paso: "Limpieza del área de trabajo (5S), retiro de demarcaciones, disposición ecológica de residuos y firma de cierre formal del ATS.",
        riesgo: "Herramientas o cables olvidados en el suelo, falta de formalización del cierre del permiso.",
        controles: "Preventivo: Inspección final de orden y aseo. Protectivo: Disposición de residuos. Reactivo: Firma de entrega formal entre técnico y supervisor SST.",
        responsable: getWorker(1),
      },
    ];
  }

  const eppsRecomendados = isHeight
    ? [
        "CASCO CON BARBUQUEJO",
        "GAFAS DE SEGURIDAD",
        "GUANTES ANTIDESLIZANTES",
        "BOTAS ANTIDESLIZANTES",
        "ARNÉS DE CUERPO COMPLETO",
        "ESLINGA CON ABSORVEDOR DE IMPACTO",
        "ESLINGA DE POSICIONAMIENTO",
        "MOSQUETON DE CIERRE AUTOMATICO",
        "LINEA DE VIDA PORTATIL",
        "KIT DE RESCATE",
      ]
    : [
        "CASCO CON BARBUQUEJO",
        "GAFAS DE SEGURIDAD",
        "GUANTES ANTIDESLIZANTES",
        "BOTAS ANTIDESLIZANTES",
      ];

  const preparacionArea = [
    { itemIndex: 0, estado: "SI" },
    { itemIndex: 1, estado: isHeight ? "SI" : "N.A." },
    { itemIndex: 2, estado: isHeight ? "SI" : "N.A." },
    { itemIndex: 3, estado: "SI" },
    { itemIndex: 4, estado: isHeight ? "SI" : "N.A." },
    { itemIndex: 5, estado: "SI" },
    { itemIndex: 6, estado: "SI" },
    { itemIndex: 7, estado: isHeight ? "SI" : "N.A." },
    { itemIndex: 8, estado: isHotWork || isConfined ? "SI" : "N.A." },
  ];

  return {
    tipoTrabajo: deducedTipoTrabajo,
    alturaAproximada: deducedAltura,
    detalleLabor: deducedDetalleLabor,
    observaciones: deducedObservaciones,
    pasos: customPasos,
    eppsRecomendados,
    preparacionArea,
  };
}


// Caché en memoria para entregar resultados instantáneos en consultas idénticas
const atsFastCache = new Map<string, any>();

const GEMINI_ATS_MODEL = "gemini-4-hydrogen";

const SST_SYSTEM_INSTRUCTION = `Actúa como un ingeniero especialista y profesional en Seguridad y Salud en el Trabajo (SST) con criterio técnico y normativo colombiano (Decreto 1072 de 2015, Resolución 4272 de 2021 para trabajo en alturas, Resolución 5018 de 2019 y RETIE para riesgo eléctrico, Resolución 0491 de 2020 para espacios confinados, y normativa técnica colombiana concordante únicamente cuando aplique a la labor descrita).

Tu tarea es analizar la "descripción de la actividad a realizar" y cualquier dato complementario del formulario para generar un Análisis de Trabajo Seguro (ATS) riguroso, específico y operativo, evitando respuestas genéricas o de relleno.

Antes de concluir los riesgos y controles, analiza internamente la descripción para identificar:
1. Las etapas o pasos operativos implícitos y explícitos de la tarea.
2. Las herramientas, máquinas, equipos, materiales o energías involucradas (eléctrica, mecánica, hidráulica, térmica, cinética, neumática, química, gravitacional, etc.).
3. Las condiciones del entorno y de la superficie de trabajo (altura/desnivel, espacios reducidos o confinados, intemperie, proximidad a partes energizadas, tráfico vehicular o peatonal, etc.).
4. La coherencia técnica entre cada peligro, su posible consecuencia y las medidas de control siguiendo la jerarquía de controles (ingeniería, administrativos/procedimientos y EPP específico).

Reglas clave:
- Basa el análisis estrictamente en lo descrito y en sus implicaciones técnicas directas; NO inventes equipos, alturas, energías ni condiciones críticas sin advertirlo explícitamente.
- Si la descripción es ambigua, incompleta o carece de datos clave para evaluar bien el riesgo, regístralo de forma puntual y accionable en "informacion_faltante_o_ambigua". Si la información suministrada es clara y suficiente, devuelve un arreglo vacío [].
- Redacta en español claro, directo y técnico, orientado a ejecución segura en campo.
- Responde únicamente con un objeto JSON válido que cumpla estrictamente con el esquema solicitado.`;

async function callGeminiATSWithRetry(
  ai: GoogleGenAI,
  prompt: string,
  schemaConfig: any,
  timeoutMs: number = 55000
): Promise<{ data: any; modelUsed: string }> {
  const maxAttempts = 2;
  let lastError: any = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    try {
      const generatePromise = (async () => {
        const response = await ai.models.generateContent({
          model: GEMINI_ATS_MODEL,
          contents: prompt,
          config: schemaConfig,
        });
        const text = response.text?.trim();
        if (!text) {
          throw new Error(`Respuesta vacía recibida del modelo ${GEMINI_ATS_MODEL}`);
        }
        return { data: JSON.parse(text), modelUsed: GEMINI_ATS_MODEL };
      })();

      const timeoutPromise = new Promise<{ data: any; modelUsed: string }>((_, reject) => {
        timerId = setTimeout(() => {
          const timeoutErr: any = new Error(
            `Tiempo de espera agotado (${Math.round(timeoutMs / 1000)}s) con ${GEMINI_ATS_MODEL}`
          );
          timeoutErr.isTimeout = true;
          reject(timeoutErr);
        }, timeoutMs);
      });

      return await Promise.race([generatePromise, timeoutPromise]);
    } catch (err: any) {
      lastError = err;
      const status = err?.status || err?.code;
      // No reintentar errores definitivos ni timeouts prolongados
      if (
        err?.isTimeout ||
        status === 400 ||
        status === 401 ||
        status === 403 ||
        status === 404
      ) {
        throw err;
      }
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
      }
    } finally {
      if (timerId) {
        clearTimeout(timerId);
      }
    }
  }

  throw lastError;
}

// API: Generate ATS with Gemini (Criterio Técnico SST Colombiano)
app.post("/api/generate-ats", async (req, res) => {
  const {
    tareaGeneral,
    tipoTrabajo,
    detalleLabor,
    altura,
    lugar,
    fechaDiligenciamiento,
    hora,
    vigenciaPermiso,
    observaciones,
    personal,
  } = req.body || {};

  const cleanTask = typeof tareaGeneral === "string" ? tareaGeneral.trim() : "";
  if (!cleanTask) {
    return res.status(400).json({
      error: "Debe ingresar la descripción de la actividad a realizar para generar el ATS.",
    });
  }

  const cleanAltura = typeof altura === "string" ? altura.trim() : "";
  const cleanTipo = typeof tipoTrabajo === "string" ? tipoTrabajo.trim() : "";
  const cleanDetalle = typeof detalleLabor === "string" ? detalleLabor.trim() : "";
  const cleanLugar = typeof lugar === "string" ? lugar.trim() : "";
  const cleanObservaciones = typeof observaciones === "string" ? observaciones.trim() : "";
  const cleanFecha = typeof fechaDiligenciamiento === "string" ? fechaDiligenciamiento.trim() : "";
  const cleanHora = typeof hora === "string" ? hora.trim() : "";
  const cleanVigencia = typeof vigenciaPermiso === "string" ? vigenciaPermiso.trim() : "";

  const personalSignature = Array.isArray(personal)
    ? personal.map((p: any) => `${p?.nombre || ""}:${p?.cargo || ""}`).join("|")
    : "";

  const cacheKey = [
    "v3_sst_10pasos",
    cleanTask.toLowerCase(),
    cleanAltura.toLowerCase(),
    cleanTipo.toLowerCase(),
    cleanLugar.toLowerCase(),
    cleanDetalle.toLowerCase(),
    cleanObservaciones.toLowerCase(),
    cleanVigencia.toLowerCase(),
    personalSignature.toLowerCase(),
  ].join("__");

  if (cleanTask.length > 3 && atsFastCache.has(cacheKey)) {
    const cachedData = atsFastCache.get(cacheKey);
    return res.json({
      ...cachedData,
      source: "gemini-ai",
      cached: true,
      model: cachedData.modelUsed || GEMINI_ATS_MODEL,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({
      error:
        "No está configurada la clave de Gemini en el servidor (GEMINI_API_KEY). Configure la clave en Settings > Secrets.",
      code: "MISSING_API_KEY",
    });
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });

    const personalListStr =
      Array.isArray(personal) && personal.length > 0
        ? personal
            .map(
              (p: any) =>
                `- ${p?.nombre || "Operativo"} (Cargo: ${p?.cargo || "No especificado"}${
                  p?.arl ? `, ARL: ${p.arl}` : ""
                })`
            )
            .join("\n")
        : "- No se registraron trabajadores específicos en el formulario (asigna roles operativos coherentes con la labor y advierte si falta conformar cuadrilla/vigía).";

    const complementaryLines = [
      `Descripción de la actividad a realizar: "${cleanTask}"`,
      `Lugar / Ubicación reportada: ${cleanLugar || "NO ESPECIFICADO"}`,
      `Tipo de trabajo reportado: ${cleanTipo || "NO ESPECIFICADO (deducir estrictamente de la actividad)"}`,
      `Altura aproximada reportada: ${cleanAltura || "NO ESPECIFICADA (deducir sin inventar; si no implica altura usar 'N/A - Nivel de piso' o advertir si hay ambigüedad)"}`,
      `Detalle operativo adicional: ${cleanDetalle || "NO ESPECIFICADO"}`,
      `Fecha / Hora / Vigencia del permiso: ${
        [cleanFecha, cleanHora, cleanVigencia].filter(Boolean).join(" · ") || "NO ESPECIFICADA"
      }`,
      cleanObservaciones ? `Observaciones previas del usuario: ${cleanObservaciones}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const prompt = `DATOS DEL FORMULARIO ATS A ANALIZAR:
${complementaryLines}

PERSONAL DISPONIBLE EN EL FORMULARIO:
${personalListStr}

CRITERIOS OPERATIVOS PARA ESTRUCTURAR LA RESPUESTA:
1. tipoTrabajo: Clasificación técnica precisa según lo descrito (sin inventar trabajos de alto riesgo no sustentados).
2. alturaAproximada:
   - Si la actividad es a nivel de piso o no existe evidencia de trabajo en alturas: coloca EXACTAMENTE "N/A - Nivel de piso".
   - Si la descripción o el formulario indican altura/desnivel, conserva o deduce con rigor el metraje; si hay indicio de altura (ej. cubierta, poste, fachada) pero sin metraje exacto, indícalo sin inventar una cifra exacta y repórtalo en "informacion_faltante_o_ambigua".
3. detalleLabor: Descripción técnica concreta del alcance, equipos/herramientas estrictamente inherentes a lo descrito y condiciones relevantes de ejecución.
4. observaciones: Recomendaciones operativas clave en campo y condiciones de parada/suspensión inmediata (criterio SST colombiano).
5. informacion_faltante_o_ambigua: Lista concreta de datos clave ausentes o ambiguos en la descripción o en el formulario que impiden precisar mejor la evaluación del riesgo (ej. nivel de tensión eléctrica y estado energizado/desenergizado, altura exacta y punto de anclaje, tipo de herramienta/maquinaria, sustancias químicas y hoja de seguridad, espacio confinado o atmósfera, condiciones climáticas/horario nocturno, interacción con tráfico o terceros). Si todo está suficientemente definido, devuelve [].
6. pasos: Genera EXACTAMENTE 10 pasos secuenciales, numerados del 1 al 10, reales y operativos para la tarea (desglosando con criterio técnico cada etapa: preparación/verificación preoperacional específica de la labor, delimitación del área, inspección de herramientas/equipos/EPP, aislamiento/control de energías o acceso seguro si aplica, etapas técnicas sucesivas de la ejecución real en campo, verificación/pruebas de calidad y seguridad, desmovilización de equipos y orden, aseo y cierre formal del permiso). Cero relleno ni pasos genéricos copiados: cada uno de los 10 pasos debe corresponder a una acción operativa concreta de esta actividad. Sé directo y conciso (máximo 1 a 2 frases concretas por campo para lectura ágil en campo y en PDF).
   En cada paso:
   - paso: Etapa operativa concreta y verificable en campo.
   - riesgo: Peligro específico + fuente/energía involucrada + consecuencia probable directa.
   - controles: Jerarquía de controles clara y aplicable: "Ingeniería: ... | Administrativo/Procedimiento: ... | EPP específico: ..." (incluye Ingeniería solo cuando exista un control técnico real aplicable al paso; no inventes controles irreales).
   - responsable: Nombre real del personal disponible o cargo técnico pertinente.
7. eppsRecomendados: Lista estrictamente coherente con los riesgos reales de la labor. Si NO hay trabajo en alturas (>= 2 m), NO incluyas arnés, eslingas, mosquetones, anclajes ni líneas de vida. Usa los nombres estándar del formato cuando apliquen (CASCO CON BARBUQUEJO, GAFAS DE SEGURIDAD, GUANTES ANTIDESLIZANTES, PROTECCION AUDITIVA, PROTECCIÓN RESPIRATORIA, BOTAS ANTIDESLIZANTES, ARNÉS DE CUERPO COMPLETO, ESLINGA CON ABSORVEDOR DE IMPACTO, ESLINGA DE POSICIONAMIENTO, MOSQUETON DE CIERRE AUTOMATICO, ANCLAJE PORTATIL (TIEE OF), LINEA DE VIDA PORTATIL, PRETALES, DESCENDEDORES, KIT DE RESCATE, AUTORRETRACTIL, SILLA PARA TRABAJO EN SUSPENSIÓN, ANDAMIOS, ESCALERA EXTENSIBLE, ESCALERA TIJERA) y agrega cualquier EPP técnico específico adicional (ej. GUANTES DIELÉCTRICOS CLASE 0, CARETA DE SOLDADURA, RESPIRADOR MEDIA CARA CON CARTUCHOS VAPORES ORGÁNICOS) solo si la tarea lo exige realmente.
8. preparacionArea: Evalúa los 9 ítems exactos (itemIndex 0 a 8) con "SI", "NO" o "N.A." según correspondan estrictamente a la labor:
   - 0: Señalización y delimitación del área de trabajo.
   - 1: Trabajo en alturas realizado por mínimo dos trabajadores ("N.A." si no hay trabajo en alturas).
   - 2: Trabajadores certificados vigentes en alturas ("N.A." si no hay trabajo en alturas).
   - 3: Trabajadores aptos con concepto médico vigente para la labor.
   - 4: Equipos de protección contra caídas en buenas condiciones ("N.A." si no hay trabajo en alturas).
   - 5: Elementos de Protección Personal (EPP) en buenas condiciones.
   - 6: Revisión de accesos al área y requerimientos de rescate/emergencia.
   - 7: Línea de vida o estructura de anclaje instalada en el lugar ("N.A." si no hay trabajo en alturas).
   - 8: Consultas y permisos especiales por espacios confinados o trabajo en caliente ("N.A." si no aplica ninguno de los dos).`;

    const config = {
      systemInstruction: SST_SYSTEM_INSTRUCTION,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.LOW,
      },
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          tipoTrabajo: {
            type: Type.STRING,
            description: "Clasificación técnica precisa del tipo de trabajo según la actividad descrita.",
          },
          alturaAproximada: {
            type: Type.STRING,
            description:
              "Altura aproximada real. Si es a nivel de piso o no implica altura DEBE ser 'N/A - Nivel de piso'. No inventar metros no indicados.",
          },
          detalleLabor: {
            type: Type.STRING,
            description:
              "Descripción técnica operativa concreta del alcance, equipos/herramientas inherentes y condiciones de ejecución.",
          },
          observaciones: {
            type: Type.STRING,
            description:
              "Observaciones preventivas clave, criterio normativo colombiano aplicable y condiciones de suspensión inmediata en campo.",
          },
          informacion_faltante_o_ambigua: {
            type: Type.ARRAY,
            description:
              "Lista de datos faltantes, ambiguos o críticos no especificados que se requieren confirmar en campo para completar la evaluación de riesgos. Vacío [] si los datos son suficientes.",
            items: { type: Type.STRING },
          },
          pasos: {
            type: Type.ARRAY,
            minItems: "10",
            maxItems: "10",
            description:
              "Lista de EXACTAMENTE 10 pasos secuenciales (numerados del 1 al 10), operativos y específicos de la actividad, sin relleno genérico.",
            items: {
              type: Type.OBJECT,
              properties: {
                numero: { type: Type.INTEGER },
                paso: {
                  type: Type.STRING,
                  description: "Etapa o paso operativo específico y verificable en campo.",
                },
                riesgo: {
                  type: Type.STRING,
                  description:
                    "Peligro específico, fuente/energía involucrada y posible consecuencia directa.",
                },
                controles: {
                  type: Type.STRING,
                  description:
                    "Medidas de control coherentes siguiendo jerarquía de controles: Ingeniería (si aplica), Administrativo/Procedimiento y EPP específico.",
                },
                responsable: {
                  type: Type.STRING,
                  description: "Nombre del personal disponible o cargo técnico asignado.",
                },
              },
              required: ["numero", "paso", "riesgo", "controles", "responsable"],
            },
          },
          eppsRecomendados: {
            type: Type.ARRAY,
            description: "Lista de EPP estrictamente requeridos por los peligros reales de la tarea.",
            items: { type: Type.STRING },
          },
          preparacionArea: {
            type: Type.ARRAY,
            description: "Evaluación de los 9 ítems (0 a 8) de verificación previa del área.",
            items: {
              type: Type.OBJECT,
              properties: {
                itemIndex: { type: Type.INTEGER },
                estado: { type: Type.STRING },
              },
              required: ["itemIndex", "estado"],
            },
          },
        },
        required: [
          "tipoTrabajo",
          "alturaAproximada",
          "detalleLabor",
          "observaciones",
          "informacion_faltante_o_ambigua",
          "pasos",
          "eppsRecomendados",
          "preparacionArea",
        ],
      },
    };

    const { data, modelUsed } = await callGeminiATSWithRetry(ai, prompt, config, 55000);

    if (cleanAltura) {
      data.alturaAproximada = cleanAltura;
    }
    if (cleanTipo) {
      data.tipoTrabajo = cleanTipo;
    }
    if (!Array.isArray(data.informacion_faltante_o_ambigua)) {
      data.informacion_faltante_o_ambigua = [];
    }
    if (Array.isArray(data.pasos)) {
      data.pasos = data.pasos.slice(0, 10).map((p: any, idx: number) => ({
        ...p,
        numero: idx + 1,
      }));
    }

    if (cleanTask.length > 3 && Array.isArray(data.pasos) && data.pasos.length === 10) {
      atsFastCache.set(cacheKey, { ...data, modelUsed });
    }

    return res.json({ ...data, source: "gemini-ai", model: modelUsed });
  } catch (geminiError: any) {
    console.error("[/api/generate-ats] Error de Gemini API:", geminiError?.message || geminiError);
    const status = Number(geminiError?.status || geminiError?.code) || 502;
    const rawMsg = String(geminiError?.message || "");

    if (status === 400 || status === 401 || status === 403 || rawMsg.includes("API_KEY_INVALID") || rawMsg.includes("PERMISSION_DENIED")) {
      return res.status(403).json({
        error:
          "La clave de Gemini API no es válida o no tiene permisos. Verifique su clave en Settings > Secrets.",
        code: "API_KEY_ERROR",
      });
    }
    if (status === 429 || rawMsg.includes("RESOURCE_EXHAUSTED")) {
      return res.status(429).json({
        error:
          "Se alcanzó el límite temporal de solicitudes de la API de Gemini. Intente nuevamente en unos segundos o revise su cuota en Settings > Secrets.",
        code: "RESOURCE_EXHAUSTED",
      });
    }
    return res.status(status >= 400 && status < 600 ? status : 502).json({
      error: `No se pudo completar el análisis técnico SST con IA: ${rawMsg || "Error de comunicación con el servicio."}`,
      code: "GEMINI_UPSTREAM_ERROR",
    });
  }
});

// Endpoint to send the generated ATS PDF via email with attachment
app.post("/api/send-pdf-email", async (req, res) => {
  try {
    const { to, subject, message, pdfBase64, filename } = req.body;

    if (!to || typeof to !== "string" || !to.trim()) {
      return res.status(400).json({ error: "Debe especificar al menos un correo de destino válido." });
    }

    if (!pdfBase64) {
      return res.status(400).json({ error: "No se proporcionó el archivo PDF adjunto." });
    }

    const safeFilename = (filename || "ATS_Seguridad_F-SST-045.pdf").replace(/[^a-zA-Z0-9_.-]/g, "_");

    // Clean base64 string
    const base64Data = pdfBase64.includes(";base64,")
      ? pdfBase64.split(";base64,").pop()!
      : pdfBase64;

    const attachmentBuffer = Buffer.from(base64Data, "base64");

    // SMTP configuration from environment variables
    const smtpHost = process.env.SMTP_HOST;
    const smtpPort = process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : 587;
    const smtpUser = process.env.SMTP_USER;
    const smtpPass = process.env.SMTP_PASS;
    const smtpFrom = process.env.SMTP_FROM || (smtpUser ? `ATS SST <${smtpUser}>` : "ATS Seguridad Laboral <ats-sst@sistema-gestion.com>");
    const smtpSecure = process.env.SMTP_SECURE === "true" || smtpPort === 465;

    let transporter: Transporter | null = null;
    let etherealUrl: string | false = false;

    if (smtpHost && smtpUser && smtpPass) {
      transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
      });
    } else {
      // Test environment: create an Ethereal test inbox for real testing & preview link
      try {
        const testAccount = await nodemailer.createTestAccount();
        transporter = nodemailer.createTransport({
          host: "smtp.ethereal.email",
          port: 587,
          secure: false,
          auth: {
            user: testAccount.user,
            pass: testAccount.pass,
          },
        });
      } catch (etherealErr) {
        console.warn("Could not create test ethereal account, simulating delivery:", etherealErr);
      }
    }

    const formattedMessage = (message || "Adjunto encontrará el formato oficial de Análisis de Trabajo Seguro (ATS) debidamente diligenciado y firmado digitalmente.")
      .replace(/\n/g, "<br/>");

    const htmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background-color: #f8fafc; border-radius: 12px; border: 1px solid #e2e8f0;">
        <div style="background: linear-gradient(135deg, #1e3a8a 0%, #2563eb 100%); padding: 20px 24px; border-radius: 8px 8px 0 0; text-align: left;">
          <h2 style="color: #ffffff; margin: 0; font-size: 19px; font-weight: 700; letter-spacing: -0.3px;">Análisis de Trabajo Seguro (ATS)</h2>
          <p style="color: #bfdbfe; margin: 4px 0 0 0; font-size: 13px;">Sistema de Gestión de Seguridad y Salud en el Trabajo · Res. 4272/2021</p>
        </div>
        <div style="background-color: #ffffff; padding: 24px; border-radius: 0 0 8px 8px; border: 1px solid #e2e8f0; border-top: none;">
          <p style="font-size: 14px; color: #334155; line-height: 1.6; margin-top: 0;">
            ${formattedMessage}
          </p>
          <div style="margin-top: 20px; padding: 14px 18px; background-color: #f0fdf4; border-radius: 8px; border: 1px solid #bbf7d0; border-left: 4px solid #16a34a;">
            <p style="margin: 0; font-size: 13px; font-weight: 700; color: #166534;">Documento Oficial Adjunto:</p>
            <p style="margin: 4px 0 0 0; font-size: 12px; color: #15803d;">
              📄 <strong>${safeFilename}</strong> (${(attachmentBuffer.length / 1024).toFixed(1)} KB)
            </p>
            <p style="margin: 2px 0 0 0; font-size: 11px; color: #166534;">
              ✓ Incluye matriz de 10 pasos técnicos y firmas de autorización.
            </p>
          </div>
          <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0 16px 0;" />
          <p style="font-size: 11px; color: #94a3b8; margin: 0; text-align: center;">
            Documento emitido y validado digitalmente a través de la plataforma ATS Seguridad Laboral.
          </p>
        </div>
      </div>
    `;

    if (transporter) {
      const info = await transporter.sendMail({
        from: smtpFrom,
        to: to.split(/[,;]/).map((e) => e.trim()).filter(Boolean).join(", "),
        subject: subject || `ATS Formato F-SST-045 - ${new Date().toLocaleDateString("es-CO")}`,
        text: message || "Adjunto encontrará el formato oficial de Análisis de Trabajo Seguro (ATS) en PDF.",
        html: htmlContent,
        attachments: [
          {
            filename: safeFilename,
            content: attachmentBuffer,
            contentType: "application/pdf",
          },
        ],
      });

      etherealUrl = nodemailer.getTestMessageUrl(info);

      return res.json({
        success: true,
        messageId: info.messageId,
        previewUrl: etherealUrl || null,
        isTestPreview: !!etherealUrl,
        recipient: to,
        filename: safeFilename,
      });
    } else {
      return res.json({
        success: true,
        recipient: to,
        filename: safeFilename,
        isSimulated: true,
        message: "PDF procesado y preparado para entrega al correo.",
      });
    }
  } catch (error: any) {
    console.error("Error sending email:", error);
    return res.status(500).json({
      error: error?.message || "Ocurrió un error al procesar el envío por correo.",
    });
  }
});

// PWA Offline synchronization endpoints
const SYNCED_RECORDS_FILE = path.join(DATA_DIR, "synced_ats_records.json");

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

app.get("/api/sync-ats", (_req, res) => {
  try {
    if (fs.existsSync(SYNCED_RECORDS_FILE)) {
      const content = fs.readFileSync(SYNCED_RECORDS_FILE, "utf-8");
      const records = JSON.parse(content || "[]");
      return res.json({ success: true, records });
    }
    return res.json({ success: true, records: [] });
  } catch (err: any) {
    console.error("Error fetching synced ATS records:", err);
    return res.status(500).json({ error: "Failed to read synced ATS records" });
  }
});

app.post("/api/sync-ats", (req, res) => {
  try {
    const incomingRecords = Array.isArray(req.body?.records) ? req.body.records : [];
    if (!incomingRecords.length) {
      return res.json({ success: true, syncedCount: 0, syncedIds: [] });
    }

    let existingRecords: any[] = [];
    if (fs.existsSync(SYNCED_RECORDS_FILE)) {
      try {
        const raw = fs.readFileSync(SYNCED_RECORDS_FILE, "utf-8");
        existingRecords = JSON.parse(raw || "[]");
      } catch (e) {
        existingRecords = [];
      }
    }

    const map = new Map<string, any>();
    // Index existing by id
    for (const rec of existingRecords) {
      if (rec?.id) map.set(rec.id, rec);
    }

    const processedIds: string[] = [];
    for (const inc of incomingRecords) {
      if (!inc || !inc.id) continue;
      const existing = map.get(inc.id);
      if (!existing) {
        map.set(inc.id, { ...inc, syncStatus: "synced", syncedAt: new Date().toISOString() });
        processedIds.push(inc.id);
      } else {
        // Only update if incoming is more recent or has valid data
        const incTime = new Date(inc.updatedAt || inc.createdAt || 0).getTime();
        const extTime = new Date(existing.updatedAt || existing.createdAt || 0).getTime();
        if (incTime >= extTime) {
          map.set(inc.id, { ...inc, syncStatus: "synced", syncedAt: new Date().toISOString() });
        }
        processedIds.push(inc.id);
      }
    }

    const mergedList = Array.from(map.values()).sort(
      (a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime()
    );

    writeJsonAtomic(SYNCED_RECORDS_FILE, mergedList);

    return res.json({
      success: true,
      syncedCount: processedIds.length,
      syncedIds: processedIds,
      totalStored: mergedList.length,
    });
  } catch (err: any) {
    console.error("Error syncing ATS records:", err);
    return res.status(500).json({ error: "Failed to sync ATS records" });
  }
});

// Delete a synced ATS history record by ID (authenticated)
app.delete("/api/sync-ats/:id", async (req, res) => {
  try {
    const verifiedUser = await verifyFirebaseIdToken(req.headers.authorization);
    if (!verifiedUser) {
      return res.status(401).json({ error: "Autenticación requerida" });
    }

    const recordId = String(req.params.id || "").trim();
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(recordId)) {
      return res.status(400).json({ error: "Identificador de registro inválido" });
    }

    if (!fs.existsSync(SYNCED_RECORDS_FILE)) {
      return res.json({ success: true, deleted: false });
    }

    const raw = fs.readFileSync(SYNCED_RECORDS_FILE, "utf-8");
    const existingRecords = JSON.parse(raw || "[]");
    if (!Array.isArray(existingRecords)) {
      return res.json({ success: true, deleted: false });
    }

    const filtered = existingRecords.filter((rec: any) => rec?.id !== recordId);
    if (filtered.length !== existingRecords.length) {
      writeJsonAtomic(SYNCED_RECORDS_FILE, filtered);
      return res.json({ success: true, deleted: true });
    }
    return res.json({ success: true, deleted: false });
  } catch (err) {
    console.error("Error deleting synced ATS record:", err);
    return res.status(500).json({ error: "Failed to delete synced ATS record" });
  }
});

// Persistent user workspace & preferences endpoints (authenticated via Firebase ID Token)
app.get("/api/user-state", async (req, res) => {
  try {
    const verifiedUser = await verifyFirebaseIdToken(req.headers.authorization);
    if (!verifiedUser) {
      return res.status(401).json({ error: "Autenticación requerida" });
    }

    const store = readUserStatesStore();
    const userEntry = Object.prototype.hasOwnProperty.call(store, verifiedUser.uid)
      ? store[verifiedUser.uid]
      : null;

    return res.json({
      success: true,
      state: userEntry ? userEntry.state : null,
      updatedAt: userEntry ? userEntry.updatedAt : null,
    });
  } catch (err) {
    console.error("Error reading persisted user state:", err);
    return res.status(500).json({ error: "No se pudo leer el estado persistente del usuario" });
  }
});

app.post("/api/user-state", async (req, res) => {
  try {
    const verifiedUser = await verifyFirebaseIdToken(req.headers.authorization);
    if (!verifiedUser) {
      return res.status(401).json({ error: "Autenticación requerida" });
    }

    const incomingState = req.body?.state;
    const forceOverwrite = Boolean(req.body?.force);

    if (
      !incomingState ||
      typeof incomingState !== "object" ||
      Array.isArray(incomingState) ||
      !incomingState.formData ||
      typeof incomingState.formData !== "object"
    ) {
      return res.status(400).json({ error: "Estructura de estado de usuario inválida" });
    }

    const cleanState = sanitizePlainJson(incomingState);
    const incomingUpdatedAtMs =
      typeof cleanState.updatedAtMs === "number" && Number.isFinite(cleanState.updatedAtMs)
        ? cleanState.updatedAtMs
        : Date.now();

    const store = readUserStatesStore();
    const existing = Object.prototype.hasOwnProperty.call(store, verifiedUser.uid)
      ? store[verifiedUser.uid]
      : null;
    const existingUpdatedAtMs = Number(existing?.state?.updatedAtMs || 0);

    if (!forceOverwrite && existing && existingUpdatedAtMs > incomingUpdatedAtMs) {
      return res.json({
        success: true,
        skippedOlder: true,
        updatedAtMs: existingUpdatedAtMs,
      });
    }

    const savedAtIso = new Date().toISOString();
    store[verifiedUser.uid] = {
      uid: verifiedUser.uid,
      email: verifiedUser.email || "",
      updatedAt: savedAtIso,
      state: {
        ...cleanState,
        updatedAtMs: incomingUpdatedAtMs,
      },
    };

    writeJsonAtomic(USER_STATES_FILE, store);

    return res.json({
      success: true,
      updatedAt: savedAtIso,
      updatedAtMs: incomingUpdatedAtMs,
    });
  } catch (err) {
    console.error("Error saving persisted user state:", err);
    return res.status(500).json({ error: "No se pudo guardar el estado persistente del usuario" });
  }
});

async function startServer() {
  const httpServer = http.createServer(app);

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const isHmrDisabled = process.env.DISABLE_HMR === "true";

    if (isHmrDisabled) {
      // Prevent @vite/client from opening a doomed WebSocket to port 24678 when HMR is disabled (works for any base path)
      app.get(/\/@vite\/client$/, (_req, res) => {
        res.type("application/javascript").send(`
const sheetsMap = new Map();
if ("document" in globalThis) {
  document.querySelectorAll("style[data-vite-dev-id]").forEach((el) => {
    sheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
}
const cspNonce = "document" in globalThis ? document.querySelector("meta[property=csp-nonce]")?.nonce : void 0;
let lastInsertedStyle;
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    if (cspNonce) style.setAttribute("nonce", cspNonce);
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => { lastInsertedStyle = void 0; }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement("afterend", style);
    }
    lastInsertedStyle = style;
  } else {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const { search, hash } = new URL(url, "http://vite.dev");
  return \`\${pathname}?\${queryToInject}\${search ? "&" + search.slice(1) : ""}\${hash || ""}\`;
}
export class ErrorOverlay extends HTMLElement {}
`);
      });
    }

    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: isHmrDisabled ? false : { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`ATS App server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
