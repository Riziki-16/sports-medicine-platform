require("dotenv").config({ path: __dirname + "/.env" });

const express = require("express");
const mysql = require("mysql2/promise");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const { createWorker } = require("tesseract.js");

const app = express();

const PORT = process.env.PORT || 3000;

// Allow frontend requests
app.use(cors());

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve medicine images
app.use("/images", express.static(path.join(__dirname, "images")));

// DATABASE CONFIGURATION


const databaseConfig = {
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: Number(process.env.DB_PORT) || 3306,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
};

// Load SSL certificate if it exists
const certificatePath = path.join(__dirname, "ca.pem");

if (fs.existsSync(certificatePath)) {
    databaseConfig.ssl = {
        ca: fs.readFileSync(certificatePath)
    };
} else {
    console.warn("Warning: ca.pem was not found. Database SSL certificate was not loaded.");
}

// Create database connection pool
const db = mysql.createPool(databaseConfig);

// Check database connection
async function checkDatabaseConnection() {
    let connection;

    try {
        connection = await db.getConnection();

        console.log("Database connection successful.");

        return true;

    } catch (error) {
        console.error("Database connection failed:", error.message);

        return false;

    } finally {
        if (connection) {
            connection.release();
        }
    }
}

// OCR WORKER CONFIGURATION

// Reuse one OCR worker instead of creating a new one every time a user scans a medicine.

let ocrWorkerPromise = null;

// Queue OCR requests so that the shared worker does not process multiple images at the same time.
let ocrQueue = Promise.resolve();

// Get the OCR worker
async function getOcrWorker() {
    if (!ocrWorkerPromise) {
        ocrWorkerPromise = createWorker("eng")
            .then(async (worker) => {

                await worker.setParameters({
                    tessedit_pageseg_mode: "6",
                    preserve_interword_spaces: "1"
                });

                console.log("OCR worker is ready.");

                return worker;
            })
            .catch((error) => {
                ocrWorkerPromise = null;

                throw error;
            });
    }

    return ocrWorkerPromise;
}

// Recognize text from an uploaded image
async function recognizeImage(imageBuffer) {

    const currentTask = ocrQueue.then(async () => {

        const worker = await getOcrWorker();

        try {

            // First attempt: normal text recognition
            await worker.setParameters({
                tessedit_pageseg_mode: "6"
            });

            let result = await worker.recognize(imageBuffer);

            let extractedText = result.data.text || "";
            let confidence = result.data.confidence || 0;

            // If very little text is found, try another
            // recognition mode that works better with
            // scattered text on medicine packaging.
            if (extractedText.trim().length < 4 || confidence < 35) {

                await worker.setParameters({
                    tessedit_pageseg_mode: "11"
                });

                const secondResult = await worker.recognize(imageBuffer);

                const secondText = secondResult.data.text || "";
                const secondConfidence = secondResult.data.confidence || 0;

                // Keep the result that gives more useful text
                if (
                    secondText.trim().length > extractedText.trim().length ||
                    secondConfidence > confidence
                ) {
                    result = secondResult;
                    extractedText = secondText;
                    confidence = secondConfidence;
                }
            }

            // Return worker to its normal recognition mode
            await worker.setParameters({
                tessedit_pageseg_mode: "6",
                preserve_interword_spaces: "1"
            });

            return {
                extractedText: extractedText.trim(),
                confidence: confidence,
                lines: extractedText
                    .split(/\r?\n/)
                    .map(line => line.trim())
                    .filter(line => line.length > 0)
            };

        } catch (error) {

            // Reset the worker if recognition fails
            try {
                await worker.terminate();
            } catch (terminationError) {
                console.error(
                    "OCR worker termination error:",
                    terminationError.message
                );
            }

            ocrWorkerPromise = null;

            throw error;
        }
    });

    // Keep the queue working even if one scan fails
    ocrQueue = currentTask.catch(() => {});

    return currentTask;
}

// IMAGE UPLOAD CONFIGURATION


const storage = multer.memoryStorage();

const upload = multer({
    storage: storage,

    limits: {
        fileSize: 5 * 1024 * 1024
    },

    fileFilter: (req, file, callback) => {

        if (file.mimetype && file.mimetype.startsWith("image/")) {
            callback(null, true);

        } else {
            callback(new Error("Only image files are allowed."));
        }
    }
});


app.get("/", (req, res) => {
    res.send("Clean Sport Kenya API is running.");
});

//FIND MEDICINE IMAGE


app.get("/find-image", (req, res) => {

    try {

        const medicineName = req.query.name;

        if (!medicineName) {
            return res.status(400).json({
                success: false,
                message: "Medicine name is required."
            });
        }

        const normalizedName = medicineName
            .toLowerCase()
            .trim()
            .replace(/[^a-z0-9]/g, "");

        const imageFolder = path.join(__dirname, "images");

        // Alternative names for medicine images
        const imageAliases = {
            betapyn: ["betayn"],
            betayn: ["betapyn"]
        };

        const possibleNames = [
            normalizedName,
            ...(imageAliases[normalizedName] || [])
        ];

        const allowedExtensions = [
            ".jpg",
            ".jpeg",
            ".png",
            ".webp",
            ".gif"
        ];

        let foundImage = null;

        for (const name of possibleNames) {

            for (const extension of allowedExtensions) {

                const imageFile = name + extension;

                const imagePath = path.join(imageFolder, imageFile);

                if (fs.existsSync(imagePath)) {
                    foundImage = imageFile;
                    break;
                }
            }

            if (foundImage) {
                break;
            }
        }

        if (!foundImage) {
            return res.status(404).json({
                success: false,
                message: "Medicine image not found."
            });
        }

        return res.json({
            success: true,
            imageUrl: "/images/" + foundImage,
            fileName: foundImage
        });

    } catch (error) {

        console.error("Find image error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Could not find medicine image."
        });
    }
});
// ========================================
// MEDICINE NAME NORMALIZATION
// ========================================

function normalizeMedicineName(name) {

    if (!name) {
        return "";
    }

    return String(name)
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]/g, "");
}

// Convert text into individual words
function getWords(text) {

    if (!text) {
        return [];
    }

    return String(text)
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter(word => word.length > 0);
}

// ========================================
// LEVENSHTEIN DISTANCE
// ========================================

// Measures how many character changes are needed
// to turn one word into another.

function levenshteinDistance(first, second) {

    const matrix = [];

    for (let i = 0; i <= second.length; i++) {
        matrix[i] = [i];
    }

    for (let j = 0; j <= first.length; j++) {
        matrix[0][j] = j;
    }

    for (let i = 1; i <= second.length; i++) {

        for (let j = 1; j <= first.length; j++) {

            if (second.charAt(i - 1) === first.charAt(j - 1)) {

                matrix[i][j] = matrix[i - 1][j - 1];

            } else {

                matrix[i][j] = Math.min(
                    matrix[i - 1][j - 1] + 1,
                    matrix[i][j - 1] + 1,
                    matrix[i - 1][j] + 1
                );
            }
        }
    }

    return matrix[second.length][first.length];
}
// ========================================
// GET AVAILABLE MEDICINE NAME SOURCES
// ========================================

async function getMedicineNameSources() {

    const [columns] = await db.query(`
        SELECT TABLE_NAME, COLUMN_NAME
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
    `);

    const availableColumns = new Set(
        columns.map(column =>
            column.TABLE_NAME + "." + column.COLUMN_NAME
        )
    );

    // Only use these known database tables and columns
    const possibleSources = [
        {
            table: "medicines",
            column: "medicine_name",
            type: "medicine"
        },
        {
            table: "brands",
            column: "brand_name",
            type: "brand"
        },
        {
            table: "substances",
            column: "chemical_name",
            type: "substance"
        },
        {
            table: "substance_names",
            column: "other_name",
            type: "substance alias"
        },
        {
            table: "sub_chemical_names",
            column: "sub_chemical_name",
            type: "sub-chemical name"
        }
    ];

    return possibleSources.filter(source =>
        availableColumns.has(
            source.table + "." + source.column
        )
    );
}

// LOAD MEDICINE NAMES

async function loadMedicineNames() {

    const sources = await getMedicineNameSources();

    if (sources.length === 0) {
        throw new Error(
            "No supported medicine-name columns were found in the database."
        );
    }

    const queries = sources.map(source => {

        return `
            SELECT
                ${source.column} AS medicine_name,
                '${source.type}' AS source_type
            FROM ${source.table}
            WHERE ${source.column} IS NOT NULL
            AND TRIM(${source.column}) <> ''
        `;
    });

    const combinedQuery = queries.join(" UNION ALL ");

    const [rows] = await db.query(combinedQuery);

    return rows
        .filter(row => row.medicine_name)
        .map(row => ({
            name: String(row.medicine_name).trim(),
            normalized: normalizeMedicineName(row.medicine_name),
            source: row.source_type
        }))
        .filter(row => row.normalized.length > 0);
}
// ========================================
// EXACT MEDICINE NAME MATCHING
// ========================================

function findExactMatches(ocrText, medicineNames) {

    const words = getWords(ocrText);

    const matches = [];

    for (const medicine of medicineNames) {

        const medicineWords = getWords(medicine.name);

        if (medicineWords.length === 0) {
            continue;
        }

        const phraseLength = medicineWords.length;

        for (let i = 0; i <= words.length - phraseLength; i++) {

            const phrase = words
                .slice(i, i + phraseLength)
                .join("");

            const medicinePhrase = medicineWords.join("");

            if (phrase === medicinePhrase) {

                matches.push({
                    name: medicine.name,
                    normalized: medicine.normalized,
                    source: medicine.source,
                    matchType: "exact",
                    distance: 0
                });

                break;
            }
        }
    }

    return matches;
}

// ========================================
// GROUP MATCHES
// ========================================

function groupMedicineMatches(matches) {

    const grouped = new Map();

    for (const match of matches) {

        const key = match.normalized;

        if (!grouped.has(key)) {

            grouped.set(key, {
                name: match.name,
                normalized: match.normalized,
                sources: [],
                matchType: match.matchType,
                distance: match.distance
            });
        }

        const existing = grouped.get(key);

        if (!existing.sources.includes(match.source)) {
            existing.sources.push(match.source);
        }

        if (match.distance < existing.distance) {
            existing.distance = match.distance;
            existing.matchType = match.matchType;
        }
    }

    return Array.from(grouped.values());
}

// FUZZY MEDICINE NAME MATCHING


function findFuzzyMatches(ocrText, medicineNames) {

    const words = getWords(ocrText);

    const matches = [];

    for (const medicine of medicineNames) {

        const medicineWords = getWords(medicine.name);

        if (medicineWords.length === 0) {
            continue;
        }

        const normalizedName = medicine.normalized;

        // Avoid unreliable fuzzy matches for very short names
        if (normalizedName.length < 5) {
            continue;
        }

        const phraseLength = medicineWords.length;

        let bestDistance = Infinity;

        for (let i = 0; i <= words.length - phraseLength; i++) {

            const phrase = words
                .slice(i, i + phraseLength)
                .join("");

            const distance = levenshteinDistance(
                phrase,
                normalizedName
            );

            if (distance < bestDistance) {
                bestDistance = distance;
            }
        }

        const allowedDistance =
            normalizedName.length >= 8 ? 2 : 1;

        if (bestDistance <= allowedDistance) {

            matches.push({
                name: medicine.name,
                normalized: medicine.normalized,
                source: medicine.source,
                matchType: "possible",
                distance: bestDistance
            });
        }
    }

    // Show the closest matches first
    matches.sort((a, b) => a.distance - b.distance);

    return matches;
}

// REMOVE DUPLICATE CANDIDATES


function removeDuplicateMatches(matches) {

    const grouped = groupMedicineMatches(matches);

    return grouped.sort((a, b) => {

        if (a.distance !== b.distance) {
            return a.distance - b.distance;
        }

        return a.name.localeCompare(b.name);
    });
}
// FIND MEDICINE NAME FROM OCR TEXT

async function findMedicineName(ocrText, lines = []) {

    const textToCheck = String(ocrText || "").trim();

    const fallbackText = Array.isArray(lines)
        ? lines.join(" ").trim()
        : "";

    const finalText = textToCheck || fallbackText;

    if (!finalText) {

        return {
            databaseChecked: false,
            identified: false,
            suggestedName: null,
            matchedSource: null,
            candidates: [],
            message: "No readable text was found."
        };
    }

    // Load names from the database
    const medicineNames = await loadMedicineNames();

    // First check for exact matches
    const exactMatches = findExactMatches(
        finalText,
        medicineNames
    );

    if (exactMatches.length > 0) {

        const candidates = removeDuplicateMatches(
            exactMatches
        );

        const firstMatch = candidates[0];

        return {
            databaseChecked: true,
            identified: true,
            suggestedName: firstMatch.name,
            matchedSource: firstMatch.sources,
            candidates: candidates,
            message: "Medicine name matched with the database."
        };
    }

    // If no exact match exists, check possible matches
    const fuzzyMatches = findFuzzyMatches(
        finalText,
        medicineNames
    );

    const candidates = removeDuplicateMatches(
        fuzzyMatches
    ).slice(0, 5);

    return {
        databaseChecked: true,
        identified: false,
        suggestedName: candidates.length > 0
            ? candidates[0].name
            : null,
        matchedSource: null,
        candidates: candidates,
        message: candidates.length > 0
            ? "Possible medicine matches were found."
            : "No matching medicine was found in the database."
    };
}

// OCR MEDICINE SCANNING ROUTE


app.post("/ocr", upload.single("medicineImage"), async (req, res) => {

    try {

        // Check whether an image was uploaded
        if (!req.file) {

            return res.status(400).json({
                success: false,
                message: "Please capture or upload a medicine image."
            });
        }

        console.log("Medicine image received.");

        // Extract text from the image
        const ocrResult = await recognizeImage(req.file.buffer);

        const extractedText = ocrResult.extractedText;

        const confidence = ocrResult.confidence;

        console.log("OCR extracted text:", extractedText);

        console.log("OCR confidence:", confidence);

        // Check whether readable text was extracted
        if (!extractedText) {

            return res.json({
                success: true,
                databaseChecked: false,
                identified: false,
                extractedText: "",
                suggestedName: null,
                matchedSource: null,
                candidates: [],
                confidence: confidence,
                message: "No readable text was found in the image. Try taking a clearer photograph."
            });
        }

        // Match the extracted text against database names
        let medicineResult;

        try {

            medicineResult = await findMedicineName(
                extractedText,
                ocrResult.lines
            );

        } catch (databaseError) {

            console.error(
                "Medicine database matching failed:",
                databaseError.message
            );

            // OCR succeeded, but database matching failed
            return res.json({
                success: true,
                databaseChecked: false,
                identified: false,
                extractedText: extractedText,
                suggestedName: null,
                matchedSource: null,
                candidates: [],
                confidence: confidence,
                databaseError: databaseError.message,
                message: "Text was extracted, but the medicine database could not be checked."
            });
        }

        // Return OCR and medicine identification results
        return res.json({

            success: true,

            databaseChecked: medicineResult.databaseChecked,

            identified: medicineResult.identified,

            extractedText: extractedText,

            suggestedName: medicineResult.suggestedName,

            matchedSource: medicineResult.matchedSource,

            candidates: medicineResult.candidates,

            confidence: confidence,

            message: medicineResult.message
        });

    } catch (error) {

        console.error("OCR scanning error:", error);

        return res.status(500).json({
            success: false,
            message: "An error occurred while processing the medicine image.",
            error: error.message
        });
    }
});

// MEDICINE SEARCH


app.get("/search", async function (req, res) {

    const medicine = req.query.medicine;
    const sport = req.query.sport;
    const country = req.query.country;

    console.log({ medicine, sport, country });

    if (!medicine || !sport || !country) {
        return res.status(400).json({
            error: "Medicine, sport and country are required"
        });
    }

    try {

        const [results] = await db.query(`

    SELECT

COALESCE(
    NULLIF(TRIM(m.medicine_name), ''),

    (
        SELECT MIN(TRIM(scn2.sub_chemical_name))
        FROM brands b2
        JOIN brand_sub_chemicals bsc2
            ON bsc2.brand_id = b2.brand_id
        JOIN sub_chemical_names scn2
            ON scn2.sub_chemical_id = bsc2.sub_chemical_id
        WHERE b2.brand_name LIKE CONCAT('%', TRIM(?), '%')
          AND b2.substance_id = s.substance_id
    ),

    (
        SELECT MIN(TRIM(scn2.sub_chemical_name))
        FROM sub_chemical_names scn2
        WHERE scn2.substance_id = s.substance_id
    ),

    (
        SELECT MIN(bn.brand_name)
        FROM brands bn
        WHERE bn.substance_id = s.substance_id
    ),

    TRIM(s.chemical_name)
) AS search_for,

TRIM(s.chemical_name) AS ingredient,
m.medicine_name AS medicine_name,
cat.category_name AS category,

(
    CASE
        WHEN EXISTS (
            SELECT 1
            FROM brands bx
            JOIN brand_sub_chemicals bcx
                ON bcx.brand_id = bx.brand_id
            WHERE bx.brand_name LIKE CONCAT('%', ?, '%')
        )
        THEN (
            SELECT GROUP_CONCAT(
                DISTINCT TRIM(scn3.sub_chemical_name)
                ORDER BY scn3.sub_chemical_name
                SEPARATOR ', '
            )
            FROM brand_sub_chemicals bsc3
            JOIN brands b3
                ON b3.brand_id = bsc3.brand_id
            JOIN sub_chemical_names scn3
                ON scn3.sub_chemical_id = bsc3.sub_chemical_id
            WHERE b3.brand_name LIKE CONCAT('%', ?, '%')
              AND b3.substance_id = s.substance_id
        )
        ELSE GROUP_CONCAT(
            DISTINCT scn.sub_chemical_name
            ORDER BY scn.sub_chemical_name
            SEPARATOR ', '
        )
    END
) AS sub_chemical_name,

sf.specific_code AS specific_code,
sf.specific_name AS specific_name,

(
    CASE
        WHEN EXISTS (
            SELECT 1
            FROM brands bx
            JOIN brand_sub_chemicals bcx
                ON bcx.brand_id = bx.brand_id
            WHERE bx.brand_name LIKE CONCAT('%', ?, '%')
        )
        THEN (
            SELECT GROUP_CONCAT(
                DISTINCT TRIM(b3.brand_name)
                ORDER BY b3.brand_name
                SEPARATOR ', '
            )
            FROM brands b3
            JOIN brand_sub_chemicals bsc
                ON bsc.brand_id = b3.brand_id
            WHERE b3.brand_name LIKE CONCAT('%', ?, '%')
              AND b3.substance_id = s.substance_id
        )
        ELSE (
            SELECT GROUP_CONCAT(
                DISTINCT names.other_name
                ORDER BY names.other_name
                SEPARATOR ', '
            )
            FROM (
                SELECT TRIM(sn2.other_name) AS other_name
                FROM substance_names sn2
                WHERE sn2.substance_id = s.substance_id

                UNION

                SELECT TRIM(scn2.sub_chemical_name) AS other_name
                FROM sub_chemical_names scn2
                WHERE scn2.substance_id = s.substance_id
            ) AS names
            WHERE names.other_name IS NOT NULL
              AND names.other_name <> ''
        )
    END
) AS other_names,

(
    SELECT GROUP_CONCAT(
        DISTINCT bg.brand_name
        ORDER BY bg.brand_name
        SEPARATOR ', '
    )
    FROM brands bg
    WHERE
        bg.medicine_id = m.medicine_id
        OR (
            bg.substance_id = s.substance_id
            AND NOT EXISTS (
                SELECT 1
                FROM brands bm
                WHERE bm.medicine_id = m.medicine_id
            )
        )
) AS brand_names,

(
    SELECT JSON_ARRAYAGG(
        JSON_OBJECT(
            'brand_id', b2.brand_id,
            'brand_name', b2.brand_name,
            'image_url', bi.image_url
        )
    )
    FROM brands b2
    LEFT JOIN brand_images bi
        ON b2.brand_id = bi.brand_id
    WHERE
        b2.medicine_id = m.medicine_id
        OR (
            b2.substance_id = s.substance_id
            AND NOT EXISTS (
                SELECT 1
                FROM brands bm
                WHERE bm.medicine_id = m.medicine_id
            )
        )
) AS brands,

sp.sports_name AS sport,
c.country_name AS country,

CASE
    WHEN s.category_id IS NOT NULL THEN 'Restricted'
    WHEN s.substance_id BETWEEN 771 AND 778 THEN 'Restricted'
    ELSE COALESCE(r.status, 'Not classified')
END AS status,

d.dosage_information AS dosage,
w.warning_information AS warning,

(
    SELECT GROUP_CONCAT(
        DISTINCT mp.program_information
        SEPARATOR '\n\n'
    )
    FROM monitoring_programs mp
    WHERE mp.substance_id = s.substance_id
) AS monitoring_program

FROM substances s

LEFT JOIN categories cat
    ON cat.category_id = s.category_id

LEFT JOIN specifics sf
    ON sf.specific_id = s.specific_id

LEFT JOIN medicine_substances ms
    ON s.substance_id = ms.substance_id

LEFT JOIN medicines m
    ON ms.medicine_id = m.medicine_id

LEFT JOIN substance_names sn
    ON s.substance_id = sn.substance_id

LEFT JOIN sub_chemical_names scn
    ON s.substance_id = scn.substance_id

LEFT JOIN dosages d
    ON s.substance_id = d.substance_id

LEFT JOIN warnings w
    ON w.substance_id = s.substance_id

LEFT JOIN restriction_rules r
    ON s.substance_id = r.substance_id
    AND r.sports_id = (
        SELECT sports_id
        FROM sports
        WHERE sports_name = ?
    )
    AND r.country_id = (
        SELECT country_id
        FROM countries
        WHERE country_name = ?
    )

LEFT JOIN sports sp
    ON r.sports_id = sp.sports_id

LEFT JOIN countries c
    ON r.country_id = c.country_id

WHERE
(
    (
        EXISTS (
            SELECT 1
            FROM brands bmap
            WHERE bmap.brand_name LIKE CONCAT('%', ?, '%')
        )
        AND EXISTS (
            SELECT 1
            FROM brands bmatch
            WHERE bmatch.brand_name LIKE CONCAT('%', ?, '%')
              AND bmatch.substance_id = s.substance_id
              AND (
                  EXISTS (
                      SELECT 1
                      FROM brand_sub_chemicals bmatchsc
                      WHERE bmatchsc.brand_id = bmatch.brand_id
                  )
                  OR TRIM(m.medicine_name) = TRIM(s.chemical_name)
              )
        )
    )
    OR
    (
        NOT EXISTS (
            SELECT 1
            FROM brands bmap
            WHERE bmap.brand_name LIKE CONCAT('%', ?, '%')
        )
        AND (
            m.medicine_name LIKE CONCAT('%', ?, '%')
            OR TRIM(s.chemical_name) LIKE CONCAT('%', ?, '%')
            OR TRIM(COALESCE(s.sub_chemical_name, '')) = ?
            OR EXISTS (
                SELECT 1
                FROM sub_chemical_names scsearch
                WHERE scsearch.substance_id = s.substance_id
                  AND scsearch.sub_chemical_name LIKE CONCAT('%', ?, '%')
            )
            OR sn.other_name LIKE CONCAT('%', ?, '%')
            OR EXISTS (
                SELECT 1
                FROM brands bsearch
                WHERE bsearch.substance_id = s.substance_id
                  AND bsearch.brand_name LIKE CONCAT('%', ?, '%')
            )
        )
    )
)

GROUP BY
    m.medicine_id,
    s.substance_id,
    sp.sports_id,
    c.country_id,
    r.status,
    d.dosage_information,
    w.warning_information

`, [
            medicine,
            medicine, medicine, medicine, medicine,
            sport, country,
            medicine, medicine, medicine,
            medicine, medicine, medicine,
            medicine, medicine, medicine
        ]);

        res.json({
            totalResults: results.length,
            results: results
        });

    } catch (error) {

        console.error("Database search error:", error);

        res.status(500).json({
            error: "Database search failed"
        });
    }
});

// GLOBAL ERROR HANDLING

app.use((error, req, res, next) => {

    console.error("Server error:", error);

    if (res.headersSent) {
        return next(error);
    }

    // Handle image upload errors
    if (error instanceof multer.MulterError) {

        if (error.code === "LIMIT_FILE_SIZE") {

            return res.status(400).json({
                success: false,
                error: "Image upload failed. Please use an image under 5MB."
            });
        }

        return res.status(400).json({
            success: false,
            error: error.message
        });
    }

    // Handle invalid image files
    if (error.message === "Only image files are allowed.") {

        return res.status(400).json({
            success: false,
            error: error.message
        });
    }

    // Handle other errors
    return res.status(500).json({
        success: false,
        error: error.message || "Something went wrong."
    });
});

// START SERVER


app.listen(PORT, async () => {

    console.log("----------------------------------");
    console.log("Clean Sport Kenya API is running.");
    console.log("Port:", PORT);
    console.log("----------------------------------");

    // Check database connection
    await checkDatabaseConnection();

    // Initialize OCR worker
    try {

        await getOcrWorker();

        console.log("OCR service initialized successfully.");

    } catch (error) {

        console.error(
            "OCR initialization failed:",
            error.message
        );

        console.log(
            "The OCR worker will try to initialize when needed."
        );
    }
});