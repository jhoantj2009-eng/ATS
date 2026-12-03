import { ATSPaso, PersonalMember } from "../types";

export interface OfflineGeneratedATS {
  tipoTrabajo: string;
  alturaAproximada: string;
  detalleLabor: string;
  observaciones: string;
  informacion_faltante_o_ambigua: string[];
  pasos: ATSPaso[];
  eppsRecomendados: string[];
  preparacionArea: Array<{ itemIndex: number; estado: "SI" | "NO" | "N.A." }>;
}

export interface OfflineATSContext {
  lugar?: string;
  vigenciaPermiso?: string;
  observaciones?: string;
}

/**
 * Motor Técnico Normativo SST local (Colombia: Decreto 1072/2015, Res. 4272/2021, Res. 5018/2019, Res. 0491/2020).
 * Genera una matriz ATS de exactamente 10 pasos operativos con jerarquía de controles
 * cuando la app opera sin conexión o en alojamiento estático sin servidor backend (ej. GitHub Pages).
 */
export function generateOfflineATS(
  tareaGeneral: string,
  personal?: PersonalMember[],
  tipoOverride?: string,
  alturaOverride?: string,
  detalleOverride?: string,
  context?: OfflineATSContext
): OfflineGeneratedATS {
  const task = (tareaGeneral || "").trim() || "Mantenimiento técnico operativo";
  const taskLower = task.toLowerCase();
  const alturaRaw = (alturaOverride || "").trim();
  const alturaLower = alturaRaw.toLowerCase();
  const lugarClean = (context?.lugar || "").trim();

  const defaultWorkers =
    personal && personal.length > 0
      ? personal.map((p) => p.nombre)
      : [
          "Técnico Ejecutor Principal",
          "Auxiliar Técnico / Apoyo",
          "Vigía SST / Control de Área",
          "Coordinador / Supervisor SST",
        ];

  const getWorker = (idx: number) => defaultWorkers[idx % defaultWorkers.length];
  const makeStep = (
    numero: number,
    paso: string,
    riesgo: string,
    controles: string,
    workerIdx: number
  ): ATSPaso => ({
    id: `p-sst-${Date.now()}-${numero}`,
    numero,
    paso,
    riesgo,
    controles,
    responsable: getWorker(workerIdx),
  });

  // Análisis técnico de condiciones, energías y entorno a partir de lo descrito
  const heightMatch =
    task.match(/(\d+(?:[.,]\d+)?)\s*(m|mts|metros)\b/i) ||
    alturaRaw.match(/(\d+(?:[.,]\d+)?)\s*(m|mts|metros)\b/i);
  const parsedMeters = heightMatch ? parseFloat(heightMatch[1].replace(",", ".")) : null;

  const mentionsGroundExplicitly =
    alturaLower.includes("n/a") ||
    alturaLower.includes("nivel de piso") ||
    taskLower.includes("nivel de piso");

  const mentionsElevatedVague =
    alturaLower.includes("sobre nivel") ||
    alturaLower.includes("altura") ||
    alturaLower.includes("elevad") ||
    taskLower.includes("sobre nivel");

  const isRoof = /(cubiert|teja|techo|asbesto|zinc|cumbrer)/i.test(taskLower);
  const isFacade = /(fachada|silleta|ventanal|andamio|torre|poste|elevador|altur)/i.test(taskLower);
  const isHotWork = /(pulidor|esmeril|amolador|disco\s+de\s+corte|corte\s+de\s+(hierro|acero|metal|tubo|varilla|lamina|lámina)|soldad|oxicorte|caliente|chisp|soplet|corte\s+met)/i.test(
    taskLower
  );
  const isGrinder = /(pulidor|esmeril|amolador|disco)/i.test(taskLower);
  const isElectric = /(electr|luminari|cable|transformador|tablero|subestac|circuit|breaker|tensi[oó]n|volt|acometid|tomacorriente)/i.test(
    taskLower
  );
  const isConfined = /(confinad|tanque|alcantarill|silo|pozo|c[aá]mara\s+subterr|foso)/i.test(taskLower);
  const isChemical = /(pintur|solvent|thinner|ep[oó]xic|qu[ií]mic|desinfecc|[aá]cido|cloro|fumig|impermeabiliz)/i.test(
    taskLower
  );
  const isLifting = /(izaje|gr[uú]a|polipasto|montacarga|diferencial|carga\s+suspend)/i.test(taskLower);

  const isHeight =
    !mentionsGroundExplicitly &&
    (isRoof ||
      isFacade ||
      mentionsElevatedVague ||
      (parsedMeters !== null && parsedMeters >= 2));

  // Deducción estricta de altura (sin inventar metros si no fueron indicados)
  let deducedAltura = "N/A - Nivel de piso";
  if (alturaRaw) {
    deducedAltura = alturaRaw;
  } else if (parsedMeters !== null) {
    deducedAltura = `${heightMatch![1]} MTS`;
  } else if (isHeight) {
    deducedAltura = "Por confirmar metraje exacto (trabajo sobre nivel)";
  }

  // Deducción precisa del tipo de trabajo
  let deducedTipo = (tipoOverride || "").trim();
  if (!deducedTipo) {
    if (isHotWork && isHeight) {
      deducedTipo = isGrinder
        ? "Trabajo en Caliente (Corte/Pulidora) y Alturas"
        : "Trabajo en Caliente / Soldadura en Alturas";
    } else if (isHotWork) {
      deducedTipo = isGrinder
        ? "Trabajo en Caliente / Corte Mecánico con Pulidora"
        : "Trabajo en Caliente / Soldadura y Corte";
    } else if (isConfined) {
      deducedTipo = "Trabajo en Espacios Confinados";
    } else if (isElectric && isHeight) {
      deducedTipo = "Mantenimiento Eléctrico y Trabajo en Alturas";
    } else if (isElectric) {
      deducedTipo = "Mantenimiento Eléctrico a Nivel de Piso";
    } else if (isRoof) {
      deducedTipo = "Trabajo en Alturas / Intervención de Cubiertas";
    } else if (isHeight) {
      deducedTipo = "Trabajo en Alturas";
    } else if (isChemical) {
      deducedTipo = "Manipulación de Sustancias Químicas / Aplicación";
    } else if (isLifting) {
      deducedTipo = "Izaje Mecánico y Movimiento de Cargas";
    } else {
      deducedTipo = "Mantenimiento Locativo / Mecánico a Nivel de Piso";
    }
  }

  // Identificación de información faltante o ambigua para validar en campo
  const missingInfo: string[] = [];
  if (task.length < 18) {
    missingInfo.push(
      "La descripción de la actividad es breve; precisar alcance exacto, materiales a intervenir y método de ejecución."
    );
  }
  if (!lugarClean) {
    missingInfo.push(
      "No se especificó el lugar o ubicación exacta del trabajo (necesario para evaluar entorno, accesos y presencia de terceros)."
    );
  }
  if (isHeight && parsedMeters === null) {
    missingInfo.push(
      `Se indica trabajo elevado ("${deducedAltura}") sin especificar altura exacta en metros; confirmar si es ≥ 2,0 m (Res. 4272/2021), sistema de acceso (andamio, escalera o plataforma) y punto de anclaje certificado.`
    );
  }
  if (isHotWork) {
    missingInfo.push(
      "Confirmar si existen materiales combustibles, inflamables o atmósferas explosivas en un radio de 11 metros y verificar disponibilidad de permiso de trabajo en caliente y extintor PQS/CO2 en sitio."
    );
    if (isGrinder) {
      missingInfo.push(
        "Confirmar especificaciones de la pulidora (diámetro y RPM del disco compatibles, guarda de seguridad instalada, interruptor hombre muerto y alimentación con protección diferencial GFCI)."
      );
    }
  }
  if (isElectric) {
    missingInfo.push(
      "Confirmar nivel de tensión del circuito (baja/media tensión), punto de seccionamiento para bloqueo y etiquetado (LOTO) y si existe proximidad a partes energizadas."
    );
  }
  if (isConfined) {
    missingInfo.push(
      "Confirmar clasificación del espacio confinado (Res. 0491/2020), equipo calibrado de medición atmosférica (O2, LEL, CO, H2S) y plan de rescate."
    );
  }
  if (isChemical) {
    missingInfo.push(
      "Confirmar disponibilidad de las Fichas de Datos de Seguridad (FDS/SGA) en sitio, ventilación del área y kit antiderrames."
    );
  }
  if (!context?.vigenciaPermiso) {
    missingInfo.push(
      "Verificar fechas y horas exactas de vigencia del permiso de trabajo seguro y condiciones climáticas si la tarea es a la intemperie."
    );
  }
  if (!personal || personal.length === 0) {
    missingInfo.push(
      "No se han designado trabajadores ejecutores en el formulario; registrar cuadrilla con cédula, cargo y ARL vigente."
    );
  }

  let customPasos: ATSPaso[] = [];
  let eppsRecomendados: string[] = [];
  let deducedObservaciones = "";

  if (isHotWork) {
    const heightNote = isHeight
      ? ` en condición elevada (${deducedAltura})`
      : " a nivel de piso";
    deducedObservaciones = isHeight
      ? `Labor de alto riesgo combinado (Trabajo en Caliente + Alturas${
          parsedMeters ? ` a ${parsedMeters} m` : ""
        }). Cumplir Res. 4272/2021 y protocolo de trabajo en caliente: despejar combustibles en radio de 11 m (incluyendo nivel inferior), usar mantas ignífugas para contener chispas, proteger eslingas/líneas de vida contra corte o quemadura, mantener extintor PQS/CO2 y vigía contra incendios hasta 30 min después de finalizar.`
      : `Labor de Trabajo en Caliente (${task}). Verificar guarda protectora y RPM del disco antes de energizar, despejar combustibles en un radio de 11 m, mantener extintor PQS/CO2 en sitio y realizar vigilancia de puntos calientes por 30 minutos al concluir. Suspender ante fallas eléctricas, chispas fuera de control o ausencia de EPP facial/térmico.`;

    customPasos = [
      makeStep(
        1,
        `Socialización del ATS, verificación de aptitud del personal y validación del permiso de trabajo en caliente${
          isHeight ? " y permiso de trabajo en alturas (Res. 4272/2021)" : ""
        } para: ${task}.`,
        "Desconocimiento de peligros térmicos, mecánicos o eléctricos; inicio de labor sin autorización o personal no apto provocando incidentes graves.",
        "Administrativo/Procedimiento: Divulgar pasos críticos, confirmar concepto médico vigente y firmar ATS/permisos antes de iniciar. | EPP específico: Casco con barbuquejo, gafas de seguridad y botas dieléctricas/antideslizantes.",
        0
      ),
      makeStep(
        2,
        `Inspección del entorno${
          lugarClean ? ` (${lugarClean})` : ""
        }, retiro de materiales combustibles en un radio de 11 m y delimitación perimetral con señalización y mamparas/mantas ignífugas.`,
        "Incendio o explosión por proyección de chispas incandescentes sobre combustibles, líquidos inflamables o hacia niveles inferiores; ingreso de terceros al área.",
        "Ingeniería: Instalar biombos o mantas ignífugas para contener chispas y ubicar extintor PQS ABC/CO2 cargado en sitio. | Administrativo/Procedimiento: Cerramiento con cinta/conos y vigía de área en piso. | EPP específico: Casco, gafas y chaleco reflectivo para vigía.",
        2
      ),
      makeStep(
        3,
        isGrinder
          ? "Inspección preoperacional de la pulidora: guarda protectora ajustada, mango auxiliar, cable/clavija sin daños, botón de seguridad y compatibilidad de RPM del disco de corte para metal."
          : "Inspección preoperacional de equipos de trabajo en caliente, cables, mangueras, válvulas antirretorno y accesorios de sujeción.",
        "Ruptura y proyección violenta de fragmentos del disco abrasivo a alta velocidad (energía cinética) o choque eléctrico por aislamiento defectuoso.",
        "Ingeniería: Conectar equipo a circuito con protección diferencial (GFCI/polo a tierra) y verificar guarda fija sin modificaciones. | Administrativo/Procedimiento: Aplicar lista de chequeo preoperacional; descartar discos fisurados, húmedos o vencidos. | EPP específico: Guantes mecánicos y gafas de seguridad.",
        0
      ),
      makeStep(
        4,
        isHeight
          ? `Verificación de sistema de acceso, puntos de anclaje certificados (≥ 5.000 lbf) y protección ignífuga de arnés, eslingas y líneas de vida para operar${heightNote}.`
          : "Adecuación de banco o superficie estable y fijación firme de la pieza de hierro/metal con prensas o tornillo de banco antes del corte.",
        isHeight
          ? "Caída a distinto nivel por anclaje deficiente o daño térmico/corte de eslingas textiles por contacto con chispas o bordes afilados."
          : "Desplazamiento brusco o proyección de la pieza metálica (energía cinética) y atrapamiento o amputación en manos por sujetar el hierro manualmente.",
        isHeight
          ? "Ingeniería: Anclaje certificado y uso de eslingas de cable de acero o fundas ignífugas (kevlar). | Administrativo/Procedimiento: Inspeccionar equipos contra caídas y prohibir anclaje en estructuras improvisadas. | EPP específico: Arnés ignífugo/cuerpo completo, eslinga con absorbedor y casco con barbuquejo."
          : "Ingeniería: Sujetar firmemente el hierro con prensas/mordazas en banco estable. | Administrativo/Procedimiento: Prohibido sostener piezas con la mano o el pie durante el corte. | EPP específico: Guantes de carnaza/vaqueta y botas con puntera de seguridad.",
        1
      ),
      makeStep(
        5,
        isHeight
          ? "Ascenso controlado con tres puntos de apoyo, posicionamiento al 100% anclado e izaje asegurado de la pulidora y herramientas mediante cuerda y portaherramientas."
          : "Tendido seguro de extensiones eléctricas por zonas secas y elevadas (sin paso vehicular/peatonal) y verificación de postura ergonómica y dirección de proyección de chispas.",
        isHeight
          ? "Caída a diferente nivel durante el ascenso o caída de herramientas/materiales metálicos sobre personal en nivel inferior."
          : "Tropiezos con cables, electrocución por cables húmedos o pisados y proyección directa de chispas hacia el cuerpo del operador o cables eléctricos.",
        isHeight
          ? "Ingeniería: Línea de vida con arrestador automático y sistemas de amarre de herramientas (drop prevention). | Administrativo/Procedimiento: Prohibido subir herramientas en la mano; confirmar área inferior despejada. | EPP específico: Arnés conectado al 100%, eslinga de posicionamiento y calzado antideslizante."
          : "Ingeniería: Extensión encauchetada industrial elevada sobre ganchos aislantes y circuito con GFCI. | Administrativo/Procedimiento: Orientar la proyección de chispas lejos del cuerpo, cables y combustibles. | EPP específico: Careta facial sobre gafas, peto de carnaza y botas dieléctricas.",
        0
      ),
      makeStep(
        6,
        isGrinder
          ? `Ejecución del corte de hierro con pulidora (${task}), sosteniendo el equipo firmemente con ambas manos, aplicando presión controlada sin forzar ni ladear el disco.`
          : `Ejecución técnica de la labor en caliente (${task}), controlando proyección de chispas, escoria incandescente y temperatura de las piezas.`,
        "Contragolpe (kickback) y fractura del disco de corte causando laceraciones graves/amputación; proyección de esquirlas incandescentes a ojos y rostro; exposición a ruido (>85 dB) y humos metálicos.",
        "Ingeniería: Guarda protectora orientada entre el disco y el operador; ventilación/extracción si es recinto cerrado. | Administrativo/Procedimiento: Operación bimanual continua, prohibido usar disco de corte para desbaste, pausas para evitar fatiga y sobrecalentamiento. | EPP específico: Careta facial de policarbonato + gafas de seguridad, protección auditiva, respirador para humos metálicos (N95/P100), guantes y peto de carnaza.",
        0
      ),
      makeStep(
        7,
        "Supervisión continua del punto de corte, control de rebabas/piezas cortadas para evitar su caída y monitoreo constante de chispas por el vigía contra incendios.",
        "Caída de segmentos metálicos cortados y calientes, quemaduras térmicas de primer a tercer grado o conato de incendio por brasas acumuladas.",
        "Ingeniería: Contención de piezas a cortar con amarre o soporte para evitar desprendimiento brusco; extintor PQS/CO2 listo a < 3 m. | Administrativo/Procedimiento: Comunicación constante ejecutor-vigía y verificación de zona libre de humo/chispas. | EPP específico: Guantes de carnaza, mangas/peto térmico y casco.",
        2
      ),
      makeStep(
        8,
        "Detención completa del disco antes de apoyar la pulidora, desconexión física de la fuente eléctrica y verificación de enfriamiento y desbarbado seguro de bordes filosos.",
        "Cortes profundos por inercia residual del disco en giro, encendido accidental del equipo o quemaduras al manipular hierro recién cortado.",
        "Ingeniería: Esperar parada total del disco y desconectar clavija de la red eléctrica antes de cambiar disco o soltar el equipo. | Administrativo/Procedimiento: Señalizar piezas calientes y manipular con pinzas o tras enfriamiento. | EPP específico: Guantes de carnaza/anticorte y gafas de seguridad.",
        1
      ),
      makeStep(
        9,
        isHeight
          ? "Descenso controlado de pulidora, extensiones y sobrantes metálicos con cuerda guía, seguido del descenso seguro del personal manteniendo conexión continua."
          : "Recolección de extensiones eléctricas, verificación del estado final de la pulidora y retiro ordenado de herramientas y sobrantes metálicos.",
        isHeight
          ? "Caída de objetos metálicos con bordes cortantes a nivel inferior y caída a diferente nivel durante el descenso."
          : "Heridas cortopunzantes por virutas o retales de hierro, sobreesfuerzos al trasladar material y daños a equipos.",
        isHeight
          ? "Ingeniería: Balde industrial y cuerda de izaje para bajar materiales; arrestador activo en línea de vida. | Administrativo/Procedimiento: Bajar primero herramientas y material antes del descenso del operador. | EPP específico: Arnés conectado, guantes de carnaza y casco con barbuquejo."
          : "Administrativo/Procedimiento: Enrollar cables sin torsión, clasificar sobrantes metálicos en contenedor rígido y levantar cargas ≤ 25 kg con técnica segura. | EPP específico: Guantes de carnaza y botas con puntera.",
        1
      ),
      makeStep(
        10,
        "Inspección final contra puntos calientes/brasas (vigilancia post-trabajo en caliente), orden y aseo (5S), disposición de residuos metálicos y cierre formal del ATS con firma del Supervisor SST.",
        "Incendio latente posterior a la salida del personal por escorias calientes ocultas; cortes a terceros por rebabas abandonadas y falta de trazabilidad del cierre.",
        "Administrativo/Procedimiento: Revisar área y niveles inferiores descartando puntos calientes (mínimo 30 min de vigilancia según protocolo), retirar demarcación y firmar cierre del permiso. | EPP específico: Guantes mecánicos, gafas y botas de seguridad.",
        2
      ),
    ];

    eppsRecomendados = [
      "CASCO CON BARBUQUEJO",
      "GAFAS DE SEGURIDAD",
      "PROTECCION AUDITIVA",
      "PROTECCIÓN RESPIRATORIA",
      "BOTAS ANTIDESLIZANTES",
      "CARETA FACIAL DE POLICARBONATO",
      "GUANTES DE CARNAZA / VAQUETA",
      "PETO Y MANGAS DE CARNAZA",
      ...(isHeight
        ? [
            "ARNÉS DE CUERPO COMPLETO",
            "ESLINGA CON ABSORVEDOR DE IMPACTO",
            "ESLINGA DE POSICIONAMIENTO",
            "MOSQUETON DE CIERRE AUTOMATICO",
            "ANCLAJE PORTATIL (TIEE OF)",
            "LINEA DE VIDA PORTATIL",
            "KIT DE RESCATE",
          ]
        : []),
    ];
  } else if (isElectric) {
    deducedObservaciones = `Labor con exposición a energía eléctrica (${task}). Aplicar estrictamente las 5 Reglas de Oro (Resolución 5018 de 2019 y RETIE): corte efectivo, bloqueo y etiquetado (LOTO), verificación de ausencia de tensión con equipo calibrado, puesta a tierra cuando aplique y señalización.${
      isHeight ? " Cumplir adicionalmente Res. 4272/2021 para trabajo en alturas." : ""
    } Suspender inmediatamente ante presencia de humedad, circuitos sin identificar o herramientas sin aislamiento dieléctrico.`;

    customPasos = [
      makeStep(
        1,
        `Socialización del ATS, confirmación de competencia/matrícula técnica (CONTE/COPNIA) y validación de permisos de riesgo eléctrico${
          isHeight ? " y trabajo en alturas" : ""
        } para: ${task}.`,
        "Intervención por personal no calificado o desconocimiento de los circuitos a intervenir, provocando errores de maniobra y contacto eléctrico.",
        "Administrativo/Procedimiento: Verificar habilitación eléctrica vigente, revisar planos unifilares y divulgar procedimiento paso a paso con firma del ATS. | EPP específico: Casco dieléctrico clase E con barbuquejo, gafas y botas dieléctricas.",
        0
      ),
      makeStep(
        2,
        `Delimitación y señalización perimetral de la zona de trabajo${
          lugarClean ? ` en ${lugarClean}` : ""
        } restringiendo el acceso a personal no autorizado.`,
        "Ingreso de terceros a zona con riesgo eléctrico o caída de herramientas sobre peatones.",
        "Ingeniería: Barreras físicas dieléctricas y señalización de peligro eléctrico. | Administrativo/Procedimiento: Designar vigía de seguridad y controlar accesos al tablero o área intervenida. | EPP específico: Casco dieléctrico y chaleco reflectivo.",
        2
      ),
      makeStep(
        3,
        "Inspección preoperacional de herramientas aisladas (1000 V), multímetro/detector de tensión calibrado y EPP dieléctrico (guantes, calzado, casco).",
        "Fallo de aislamiento por herramienta deteriorada o lectura falsa de tensión causando electrocución o arco eléctrico.",
        "Ingeniería: Probar el detector de tensión en una fuente conocida antes y después de medir (prueba vivo-muerto-vivo). | Administrativo/Procedimiento: Inspección neumática/visual de guantes dieléctricos y descarte de herramientas con aislamiento fisurado. | EPP específico: Guantes dieléctricos según tensión y gafas con filtro UV/impacto.",
        0
      ),
      makeStep(
        4,
        "Aplicación de las 5 Reglas de Oro: corte efectivo de todas las fuentes de alimentación, bloqueo y etiquetado (LOTO) personal y verificación de ausencia de tensión.",
        "Reenergización accidental del circuito o contacto con energía eléctrica remanente causando choque eléctrico, quemaduras por arco o muerte.",
        "Ingeniería: Candado y tarjeta personal LOTO en el interruptor seccionado y verificación de tensión cero fase-fase y fase-tierra. | Administrativo/Procedimiento: Confirmar corte visible y prohibir retiro de candado por terceros. | EPP específico: Guantes dieléctricos, careta contra arco eléctrico (si aplica) y botas dieléctricas.",
        0
      ),
      makeStep(
        5,
        isHeight
          ? `Instalación y verificación de acceso dieléctrico (escalera de fibra de vidrio o andamio certificado) y sistema contra caídas para operar a ${deducedAltura}.`
          : "Verificación de condiciones de la superficie de trabajo (piso seco, iluminación adecuada, orden y ausencia de partes energizadas adyacentes expuestas).",
        isHeight
          ? "Caída a distinto nivel o conducción eléctrica a través de estructuras metálicas cercanas a redes."
          : "Resbalones, tropiezos o contacto accidental con barrajes/circuitos vecinos energizados.",
        isHeight
          ? "Ingeniería: Uso exclusivo de escalera de fibra de vidrio o plataforma aislada y anclaje certificado ≥ 5.000 lbf. | Administrativo/Procedimiento: Mantener distancias mínimas de seguridad RETIE. | EPP específico: Arnés dieléctrico, eslinga con absorbedor y casco dieléctrico."
          : "Ingeniería: Colocar mantas o barreras aislantes sobre partes energizadas adyacentes e iluminación portátil adecuada. | Administrativo/Procedimiento: Mantener piso seco y despejado. | EPP específico: Botas dieléctricas y guantes dieléctricos.",
        1
      ),
      makeStep(
        6,
        `Ejecución técnica principal: ${task}, manipulando conductores, empalmes o componentes con herramientas aisladas y manteniendo control permanente del circuito.`,
        "Choque eléctrico por retorno imprevisto, cortocircuito por contacto entre fases o lesiones mecánicas en manos.",
        "Ingeniería: Mantener bloqueo LOTO activo y herramientas aisladas certificadas. | Administrativo/Procedimiento: Trabajar un conductor a la vez, retirar objetos metálicos personales (anillos, relojes, cadenas). | EPP específico: Guantes dieléctricos con sobreguante de cuero, gafas y ropa en algodón.",
        0
      ),
      makeStep(
        7,
        "Inspección técnica de conexiones, apriete de bornes, verificación de aislamiento/continuidad y aseguramiento de tapas o envolventes antes de energizar.",
        "Cortocircuito, arco eléctrico o falla a tierra al restablecer el suministro por conexiones flojas o herramientas olvidadas dentro del equipo.",
        "Ingeniería: Verificación con instrumento de medición (continuidad/aislamiento) y cierre de cubiertas protectoras. | Administrativo/Procedimiento: Conteo de herramientas y confirmación de despeje total del equipo. | EPP específico: Gafas de seguridad y guantes dieléctricos.",
        1
      ),
      makeStep(
        8,
        "Retiro coordinado de bloqueos LOTO, notificación al personal del área, restablecimiento controlado de energía y pruebas funcionales del sistema intervenido.",
        "Energización con personal aún expuesto o disparo por falla eléctrica causando arco eléctrico.",
        "Administrativo/Procedimiento: Avisar verbalmente antes de energizar, retirar candados solo por su titular y operar el interruptor en posición lateral segura. | EPP específico: Gafas/careta de seguridad, guantes y botas dieléctricas.",
        0
      ),
      makeStep(
        9,
        "Desmovilización ordenada de herramientas aisladas, equipos de medición y accesorios dieléctricos.",
        "Daño de instrumentos de medición, golpes o tropiezos con cables y escaleras durante el retiro.",
        "Administrativo/Procedimiento: Guardar instrumentos en estuches secos y verificar integridad del EPP dieléctrico post-uso. | EPP específico: Guantes mecánicos y calzado dieléctrico.",
        1
      ),
      makeStep(
        10,
        "Orden y aseo (5S), disposición de residuos eléctricos/RAEE, retiro de señalización y firma de entrega y cierre formal del ATS con el Supervisor SST.",
        "Contaminación por residuos electrónicos, riesgo de tropiezos por sobrantes de cable y falta de cierre documental del permiso.",
        "Administrativo/Procedimiento: Segregar residuos eléctricos en punto autorizado y formalizar cierre del ATS verificando operación normal. | EPP específico: Guantes y gafas de seguridad.",
        2
      ),
    ];

    eppsRecomendados = [
      "CASCO CON BARBUQUEJO",
      "GAFAS DE SEGURIDAD",
      "BOTAS DIELÉCTRICAS ANTIDESLIZANTES",
      "GUANTES DIELÉCTRICOS SEGÚN TENSIÓN",
      ...(isHeight
        ? [
            "ARNÉS DE CUERPO COMPLETO",
            "ESLINGA CON ABSORVEDOR DE IMPACTO",
            "ESLINGA DE POSICIONAMIENTO",
            "MOSQUETON DE CIERRE AUTOMATICO",
            "ANCLAJE PORTATIL (TIEE OF)",
            "LINEA DE VIDA PORTATIL",
            "KIT DE RESCATE",
          ]
        : []),
    ];
  } else if (isHeight) {
    deducedObservaciones = `Labor en alturas (${deducedAltura}). Cumplir estrictamente Resolución 4272 de 2021: mínimo dos trabajadores con certificación vigente, concepto médico apto para alturas, inspección preoperacional de equipos contra caídas y plan de rescate activo en sitio. Suspender de inmediato ante lluvia, tormenta eléctrica o vientos fuertes.`;

    customPasos = [
      makeStep(
        1,
        `Socialización del ATS, verificación de certificación vigente en alturas (Res. 4272/2021), estado de salud y condiciones climáticas para: ${task}.`,
        "Ejecución por personal no certificado o no apto; cambios climáticos (lluvia, viento fuerte) que incrementan riesgo de caída a distinto nivel.",
        "Administrativo/Procedimiento: Verificar certificados y concepto médico vigente, realizar charla preoperacional y evaluar condiciones climáticas antes de ascender. | EPP específico: Casco tipo II con barbuquejo de 3 puntos, gafas y botas antideslizantes.",
        0
      ),
      makeStep(
        2,
        `Delimitación y señalización perimetral del área inferior${
          lugarClean ? ` en ${lugarClean}` : ""
        } con cinta de peligro, conos y designación de vigía en tierra.`,
        "Impacto a terceros o personal de apoyo por caída de herramientas, materiales o residuos desde altura.",
        "Ingeniería: Cerramiento físico continuo en toda la proyección vertical de la zona de trabajo. | Administrativo/Procedimiento: Mantener vigía permanente en tierra restringiendo el paso. | EPP específico: Casco con barbuquejo y chaleco reflectivo.",
        2
      ),
      makeStep(
        3,
        "Inspección preoperacional detallada de arnés de cuerpo completo, eslingas con absorbedor, mosquetones, línea de vida, sistema de acceso y kit de rescate.",
        "Falla catastrófica de equipo contra caídas por costuras deterioradas, corrosión en herrajes o equipos sin certificación/inspección anual.",
        "Administrativo/Procedimiento: Diligenciar lista de chequeo preoperacional de equipos contra caídas y retirar de servicio cualquier elemento con desgaste o impacto previo. | EPP específico: Arnés de cuerpo completo certificado y guantes antideslizantes.",
        0
      ),
      makeStep(
        4,
        "Inspección y aseguramiento de puntos de anclaje certificados (resistencia mínima 5.000 lbf por persona) e instalación del sistema de acceso y línea de vida.",
        "Desprendimiento del anclaje o falla de estabilidad del andamio/escalera causando caída libre a distinto nivel.",
        "Ingeniería: Utilizar únicamente puntos de anclaje estructurales certificados y protectores de aristas en líneas de vida. | Administrativo/Procedimiento: Validación por Coordinador de Trabajo en Alturas antes de autorizar ascenso. | EPP específico: Arnés, conector certificado y casco con barbuquejo.",
        1
      ),
      makeStep(
        5,
        `Ascenso controlado al punto de trabajo (${deducedAltura}) conservando tres puntos de apoyo y conexión continua al sistema de detención de caídas.`,
        "Resbalón en peldaños, pérdida de equilibrio o caída pendular durante el ascenso.",
        "Ingeniería: Arrestador de caídas en línea de vida vertical o doble eslinga en Y. | Administrativo/Procedimiento: Prohibido ascender cargando herramientas en la mano; usar cuerda guía o bolsos porta-herramientas. | EPP específico: Arnés conectado, botas antideslizantes y guantes de agarre.",
        0
      ),
      makeStep(
        6,
        `Posicionamiento seguro con 100% de amarre continuo e izaje controlado de herramientas y materiales necesarios para: ${task}.`,
        "Caída de herramientas o materiales a nivel inferior y desconexión involuntaria al cambiar de posición.",
        "Ingeniería: Cordines de amarre de herramientas (drop prevention) y polea/cuerda para izaje de cargas. | Administrativo/Procedimiento: Mantener siempre al menos un gancho anclado y coordinar maniobras de izaje con el vigía en piso. | EPP específico: Eslinga de posicionamiento, eslinga con absorbedor y casco.",
        1
      ),
      makeStep(
        7,
        `Ejecución técnica de la labor en altura: ${task}, controlando estabilidad corporal, bordes vivos, herramientas y superficie de apoyo.`,
        "Caída a distinto nivel, atrapamientos o cortes en manos, fatiga postural y proyección de partículas a ojos.",
        "Ingeniería: Anclaje por encima del hombro para reducir distancia de caída libre y asegurar superficie de trabajo. | Administrativo/Procedimiento: Evitar sobreestiramientos laterales y realizar pausas para prevenir fatiga. | EPP específico: Arnés, gafas de seguridad, guantes antideslizantes y casco con barbuquejo.",
        0
      ),
      makeStep(
        8,
        "Monitoreo continuo del entorno (viento, lluvia, proximidad a redes o tráfico inferior) y comunicación permanente entre ejecutores y vigía.",
        "Cambio súbito de condiciones atmosféricas o emergencia médica en altura con riesgo de síndrome del arnés.",
        "Administrativo/Procedimiento: Mantener comunicación radial/visual permanente y kit de rescate verificado en piso listo para activación inmediata. | EPP específico: Casco, arnés con trauma straps (cintas antitrauma).",
        2
      ),
      makeStep(
        9,
        "Descenso controlado de herramientas, equipos y sobrantes mediante cuerda guía, seguido del descenso ordenado del personal manteniendo conexión al sistema.",
        "Caída de objetos durante la desmovilización o resbalón por descenso apresurado.",
        "Ingeniería: Bajar cargas amarradas con cuerda guía y arrestador de caídas activo hasta pisar nivel seguro. | Administrativo/Procedimiento: Verificar despeje inferior antes de bajar materiales y descender sin afán. | EPP específico: Arnés conectado, guantes y botas antideslizantes.",
        0
      ),
      makeStep(
        10,
        "Retiro de demarcación, inspección post-uso de equipos contra caídas, orden y aseo (5S), disposición de residuos y cierre formal del permiso con el Supervisor SST.",
        "Residuos o herramientas abandonadas generando tropiezos; deterioro inadvertido de equipos de alturas para usos futuros.",
        "Administrativo/Procedimiento: Almacenar equipos contra caídas limpios y secos, disponer residuos adecuadamente y firmar cierre formal del ATS. | EPP específico: Guantes mecánicos y botas de seguridad.",
        2
      ),
    ];

    eppsRecomendados = [
      "CASCO CON BARBUQUEJO",
      "GAFAS DE SEGURIDAD",
      "GUANTES ANTIDESLIZANTES",
      "BOTAS ANTIDESLIZANTES",
      "ARNÉS DE CUERPO COMPLETO",
      "ESLINGA CON ABSORVEDOR DE IMPACTO",
      "ESLINGA DE POSICIONAMIENTO",
      "MOSQUETON DE CIERRE AUTOMATICO",
      "ANCLAJE PORTATIL (TIEE OF)",
      "LINEA DE VIDA PORTATIL",
      "KIT DE RESCATE",
    ];
  } else {
    deducedObservaciones = isConfined
      ? `Labor en espacio confinado (${task}). Cumplir Resolución 0491 de 2020: monitoreo atmosférico continuo (O2 19,5%-23,5%, LEL <10%, CO, H2S), ventilación forzada, vigía exterior permanente y plan de rescate en sitio.`
      : isChemical
      ? `Labor con manipulación de productos químicos (${task}). Mantener Fichas de Datos de Seguridad (FDS/SGA) en sitio, ventilación adecuada, prohibición de fuentes de ignición y kit antiderrames disponible.`
      : `Labor ejecutada a nivel de piso (${task}). Cumplir lineamientos del SG-SST (Decreto 1072/2015): mantener delimitación del área, herramientas inspeccionadas, posturas ergonómicas y orden y aseo continuo.`;

    customPasos = [
      makeStep(
        1,
        `Socialización del ATS, verificación de aptitud del personal y revisión de procedimientos seguros aplicables a: ${task}.`,
        "Desconocimiento de peligros propios de la actividad o condiciones inseguras no detectadas antes de iniciar.",
        "Administrativo/Procedimiento: Realizar charla preoperacional de 5 minutos, validar permisos aplicables y firmar ATS antes de intervenir. | EPP específico: Casco, gafas de seguridad y botas antideslizantes.",
        0
      ),
      makeStep(
        2,
        `Delimitación y señalización del área de trabajo${
          lugarClean ? ` (${lugarClean})` : ""
        } para controlar tránsito peatonal o vehicular cercano.`,
        "Atropellamiento, golpes por terceros o interferencia con operaciones adyacentes.",
        "Ingeniería: Barreras físicas, conos y cinta de señalización perimetral. | Administrativo/Procedimiento: Mantener rutas de evacuación despejadas y control de acceso. | EPP específico: Calzado de seguridad y chaleco reflectivo si hay tráfico.",
        2
      ),
      makeStep(
        3,
        isConfined
          ? "Medición inicial de atmósfera (O2, LEL, CO, H2S), instalación de ventilación forzada e inspección de equipos de rescate y comunicación."
          : isChemical
          ? "Revisión de Fichas de Datos de Seguridad (FDS/SGA), verificación de ventilación natural/forzada y ubicación de kit antiderrames y lavaojos."
          : "Inspección preoperacional de herramientas manuales/eléctricas, guardas de seguridad y Elementos de Protección Personal (EPP).",
        isConfined
          ? "Atmósfera deficiente en oxígeno, tóxica o explosiva provocando asfixia, intoxicación o explosión."
          : isChemical
          ? "Inhalación de vapores orgánicos/tóxicos, contacto dérmico u ocular con químicos o derrame ambiental."
          : "Uso de herramientas defectuosas o sin guarda causando cortes, golpes o choque eléctrico.",
        isConfined
          ? "Ingeniería: Ventilación mecánica continua y medidor multigás calibrado con alarma. | Administrativo/Procedimiento: Autorizar ingreso solo con valores dentro de límites permisibles y vigía exterior permanente. | EPP específico: Respirador adecuado, arnés de rescate y casco."
          : isChemical
          ? "Ingeniería: Ventilación forzada/extracción localizada y bandeja de contención secundaria. | Administrativo/Procedimiento: Verificar compatibilidad química y etiquetado SGA en todos los envases. | EPP específico: Respirador con cartuchos específicos, gafas selladas y guantes resistentes a químicos (nitrilo/neopreno)."
          : "Ingeniería: Verificar guardas fijas y conexiones eléctricas con polo a tierra/GFCI. | Administrativo/Procedimiento: Lista de chequeo preoperacional y retiro inmediato de herramientas no conformes. | EPP específico: Guantes mecánicos y gafas de seguridad.",
        0
      ),
      makeStep(
        4,
        "Inspección de la superficie de trabajo a nivel de piso (humedad, desniveles, obstrucciones, iluminación y energías presentes) y aislamiento seguro si aplica.",
        "Caídas al mismo nivel, resbalones, tropiezos o liberación inesperada de energías residuales.",
        "Ingeniería: Secar/despejar pisos, instalar iluminación portátil y bloquear/etiquetar (LOTO) equipos con energía peligrosa. | Administrativo/Procedimiento: Confirmar área libre de obstáculos antes de ingresar materiales. | EPP específico: Botas antideslizantes y casco.",
        1
      ),
      makeStep(
        5,
        `Alistamiento, traslado y ubicación ergonómica de materiales, insumos y herramientas requeridos para: ${task}.`,
        "Lesiones osteomusculares por sobreesfuerzo en manejo manual de cargas (>25 kg) o atrapamiento de dedos al apilar.",
        "Ingeniería: Utilizar ayudas mecánicas (carretillas, estibadores) para cargas pesadas o voluminosas. | Administrativo/Procedimiento: Levantamiento flexionando rodillas con espalda recta o entre dos personas. | EPP específico: Guantes antideslizantes y botas con puntera de seguridad.",
        0
      ),
      makeStep(
        6,
        `Ejecución operativa inicial de la labor: ${task}, aplicando técnica segura, control de puntos de pellizco y herramientas acordes a la tarea.`,
        "Atrapamientos, golpes, laceraciones en extremidades o proyección de partículas/salpicaduras hacia ojos y piel.",
        "Ingeniería: Emplear herramientas con guarda/diseño adecuado y barreras contra proyección. | Administrativo/Procedimiento: Mantener manos fuera de la línea de fuego y concentrarse exclusivamente en la maniobra. | EPP específico: Gafas de seguridad, guantes adecuados al riesgo y protección auditiva/respiratoria si aplica.",
        1
      ),
      makeStep(
        7,
        `Continuación y ajuste técnico de: ${task}, controlando exposición a ruido, polvo, vapores o posturas prolongadas durante la operación.`,
        "Fatiga física, lesiones por movimientos repetitivos, inhalación de material particulado/vapores o accidentes por exceso de confianza.",
        "Administrativo/Procedimiento: Rotación de tareas, pausas activas programadas y verificación periódica por el supervisor/vigía. | EPP específico: Mantener uso continuo de EPP definido para la tarea.",
        0
      ),
      makeStep(
        8,
        "Verificación técnica, inspección de calidad y pruebas controladas de operación del trabajo realizado.",
        "Fallas operativas, atrapamientos o proyección de elementos durante la prueba funcional.",
        "Ingeniería: Verificar reinstalación de guardas y dispositivos de seguridad antes de probar. | Administrativo/Procedimiento: Ejecutar pruebas siguiendo ficha técnica con personal fuera de la zona de riesgo. | EPP específico: Gafas de seguridad y guantes.",
        1
      ),
      makeStep(
        9,
        "Desconexión de equipos, recolección ordenada de herramientas, cables y envases utilizados en la labor.",
        "Tropiezos con cables o mangueras, derrames residuales o deterioro de herramientas durante el retiro.",
        "Administrativo/Procedimiento: Desenergizar equipos antes de recoger cables, cerrar envases herméticamente y verificar inventario de herramientas. | EPP específico: Guantes mecánicos/químicos según corresponda y botas antideslizantes.",
        2
      ),
      makeStep(
        10,
        "Limpieza integral del área (5S), segregación y disposición final de residuos, retiro de demarcación y firma de cierre formal del ATS.",
        "Condiciones inseguras residuales para usuarios del área, contaminación ambiental por residuos mal dispuestos y cierre incompleto del permiso.",
        "Administrativo/Procedimiento: Clasificar residuos por código de colores (ordinarios, aprovechables, peligrosos) y formalizar entrega del área con firma del Supervisor SST. | EPP específico: Guantes y gafas de seguridad.",
        2
      ),
    ];

    eppsRecomendados = [
      "CASCO CON BARBUQUEJO",
      "GAFAS DE SEGURIDAD",
      "GUANTES ANTIDESLIZANTES",
      "BOTAS ANTIDESLIZANTES",
      ...(isChemical || isConfined ? ["PROTECCIÓN RESPIRATORIA"] : []),
      ...(isChemical ? ["GUANTES RESISTENTES A QUÍMICOS (NITRILO)"] : []),
    ];
  }

  const deducedDetalle =
    (detalleOverride || "").trim() ||
    `Ejecución técnica y operativa de: ${task}${
      lugarClean ? ` en ${lugarClean}` : ""
    }, aplicando control de peligros según jerarquía de controles (ingeniería, administrativos/procedimientos y EPP específico) bajo criterio normativo SST colombiano.`;

  const preparacionArea = [
    { itemIndex: 0, estado: "SI" as const },
    { itemIndex: 1, estado: isHeight ? ("SI" as const) : ("N.A." as const) },
    { itemIndex: 2, estado: isHeight ? ("SI" as const) : ("N.A." as const) },
    { itemIndex: 3, estado: "SI" as const },
    { itemIndex: 4, estado: isHeight ? ("SI" as const) : ("N.A." as const) },
    { itemIndex: 5, estado: "SI" as const },
    { itemIndex: 6, estado: "SI" as const },
    { itemIndex: 7, estado: isHeight ? ("SI" as const) : ("N.A." as const) },
    { itemIndex: 8, estado: isHotWork || isConfined ? ("SI" as const) : ("N.A." as const) },
  ];

  return {
    tipoTrabajo: deducedTipo,
    alturaAproximada: deducedAltura,
    detalleLabor: deducedDetalle,
    observaciones: deducedObservaciones,
    informacion_faltante_o_ambigua: missingInfo,
    pasos: customPasos,
    eppsRecomendados,
    preparacionArea,
  };
}
