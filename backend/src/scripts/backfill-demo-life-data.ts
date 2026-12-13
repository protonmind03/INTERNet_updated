import "dotenv/config";
import { Client } from "pg";
import { buildSsl } from "../services/db";
import { composePhilippineAddress } from "../routes/formPrefill";
import { PH_PG_OPTIONS } from "../services/phTime";

/*
|--------------------------------------------------------------------------
| DEMO / SHOWCASE STUDENT LIFE-DATA BACKFILL
|--------------------------------------------------------------------------
|
| Populates realistic PSU Student Master File Maintenance demo data for
| showcase & demo student accounts ONLY (@psu.example, @internet.test,
| @demo.invalid, DEMO-%). Safe and idempotent; never touches real accounts.
|
*/

type DemoLifeProfile = {
  first_name: string;
  middle_name: string;
  last_name: string;
  suffix?: string | null;
  student_batch: string;
  student_class: string;
  sex: "male" | "female";
  province_origin: string;
  nationality: string;
  religion: string;
  date_of_birth: string;
  place_of_birth: string;
  civil_status: "single" | "married" | "widowed" | "separated";
  birth_order: string;
  lrn: string;
  mother_tongue: string;
  address_region: string;
  address_province: string;
  address_city: string;
  address_zip: string;
  address_barangay: string;
  address_street: string;
  phone: string;
  home_phone: string;
  guardian_name: string;
  guardian_phone: string;
  guardian_relationship: string;
  guardian_job: string;
  emergency_contact_name: string;
  emergency_contact_phone: string;
  financial_source: string;
};

const FEATURED_DEMO_PROFILES: Record<string, DemoLifeProfile> = {
  "23-LN-0101": {
    first_name: "Alexis King",
    middle_name: "Ochenta",
    last_name: "Gutierrez",
    student_batch: "2023",
    student_class: "Old Student",
    sex: "male",
    province_origin: "PANGASINAN",
    nationality: "Filipino",
    religion: "Iglesia ni Cristo",
    date_of_birth: "2003-05-01",
    place_of_birth: "SAN CARLOS CITY, PANGASINAN",
    civil_status: "single",
    birth_order: "1st",
    lrn: "101637120156",
    mother_tongue: "Filipino",
    address_region: "REGION I",
    address_province: "PANGASINAN",
    address_city: "DAGUPAN CITY",
    address_zip: "2400",
    address_barangay: "CARANGLAAN",
    address_street: "Riles Rd., Maharlika Vill., Caranglaan",
    phone: "09541060965",
    home_phone: "09396477645",
    guardian_name: "Hydie Gutierrez",
    guardian_phone: "09396477645",
    guardian_relationship: "Mother",
    guardian_job: "Sari-Sari Store Owner",
    emergency_contact_name: "Hydie Gutierrez",
    emergency_contact_phone: "09396477645",
    financial_source: "Parents",
  },
  "23-LN-0102": {
    first_name: "Michael Angelo",
    middle_name: "Santos",
    last_name: "Bustillo",
    student_batch: "2023",
    student_class: "Old Student",
    sex: "male",
    province_origin: "PANGASINAN",
    nationality: "Filipino",
    religion: "Roman Catholic",
    date_of_birth: "2003-09-14",
    place_of_birth: "LINGAYEN, PANGASINAN",
    civil_status: "single",
    birth_order: "2nd",
    lrn: "101641120289",
    mother_tongue: "Pangasinan",
    address_region: "REGION I",
    address_province: "PANGASINAN",
    address_city: "LINGAYEN",
    address_zip: "2401",
    address_barangay: "POBLACION",
    address_street: "42 Artacho St., Poblacion",
    phone: "09174281930",
    home_phone: "09174281931",
    guardian_name: "Roberto Bustillo",
    guardian_phone: "09174281931",
    guardian_relationship: "Father",
    guardian_job: "Government Employee",
    emergency_contact_name: "Roberto Bustillo",
    emergency_contact_phone: "09174281931",
    financial_source: "Parents",
  },
  "23-LN-0103": {
    first_name: "Xianna Kate",
    middle_name: "Bautista",
    last_name: "Calpo",
    student_batch: "2023",
    student_class: "Old Student",
    sex: "female",
    province_origin: "PANGASINAN",
    nationality: "Filipino",
    religion: "Roman Catholic",
    date_of_birth: "2004-02-19",
    place_of_birth: "BINMALEY, PANGASINAN",
    civil_status: "single",
    birth_order: "1st",
    lrn: "101648120312",
    mother_tongue: "Filipino",
    address_region: "REGION I",
    address_province: "PANGASINAN",
    address_city: "BINMALEY",
    address_zip: "2417",
    address_barangay: "GAYAMAN",
    address_street: "18 Rizal Ave., Gayaman",
    phone: "09265193044",
    home_phone: "09265193045",
    guardian_name: "Marites Calpo",
    guardian_phone: "09265193045",
    guardian_relationship: "Mother",
    guardian_job: "Public School Teacher",
    emergency_contact_name: "Marites Calpo",
    emergency_contact_phone: "09265193045",
    financial_source: "Scholarship / Grant",
  },
  "23-LN-0104": {
    first_name: "John Vincent",
    middle_name: "Cruz",
    last_name: "Camero",
    student_batch: "2023",
    student_class: "Old Student",
    sex: "male",
    province_origin: "PANGASINAN",
    nationality: "Filipino",
    religion: "Roman Catholic",
    date_of_birth: "2003-11-27",
    place_of_birth: "CALASIAO, PANGASINAN",
    civil_status: "single",
    birth_order: "3rd",
    lrn: "101652120408",
    mother_tongue: "Pangasinan",
    address_region: "REGION I",
    address_province: "PANGASINAN",
    address_city: "CALASIAO",
    address_zip: "2418",
    address_barangay: "BUED",
    address_street: "105 McArthur Highway, Bued",
    phone: "09358274190",
    home_phone: "09358274191",
    guardian_name: "Elena Camero",
    guardian_phone: "09358274191",
    guardian_relationship: "Mother",
    guardian_job: "Small Business Owner",
    emergency_contact_name: "Elena Camero",
    emergency_contact_phone: "09358274191",
    financial_source: "Parents",
  },
};

const TOWNS = [
  { city: "LINGAYEN", zip: "2401", barangay: "LIBSONG WEST", street: "14 Alvear St." },
  { city: "DAGUPAN CITY", zip: "2400", barangay: "PANTAL", street: "28 Perez Blvd." },
  { city: "BINMALEY", zip: "2417", barangay: "SAN ISIDRO NORTE", street: "73 Burgos St." },
  { city: "CALASIAO", zip: "2418", barangay: "SAN MIGUEL", street: "92 Judge Jose De Venecia Rd." },
  { city: "SAN CARLOS CITY", zip: "2420", barangay: "ROXAS BLVD.", street: "51 Palaris St." },
  { city: "MANGALDAN", zip: "2432", barangay: "BARI", street: "19 Rizal St." },
  { city: "BUGALLON", zip: "2416", barangay: "POBLACION", street: "64 Romulo Highway" },
  { city: "LABRADOR", zip: "2402", barangay: "POBLACION", street: "37 National Rd." },
] as const;

const RELIGIONS = ["Roman Catholic", "Born Again Christian", "Iglesia ni Cristo", "Methodist", "Seventh-day Adventist"] as const;
const JOBS = ["Government Employee", "Public School Teacher", "Small Business Owner", "Farmer", "OFW", "Private Employee", "Vendor"] as const;
const FINANCIALS = ["Parents", "Scholarship / Grant", "Parents", "Working Student / Self-Supporting", "Relatives / Guardian"] as const;
const ORDERS = ["1st", "2nd", "3rd", "4th"] as const;
const FEMALE_FIRST_HINTS = new Set([
  "andrea", "kimberly", "patricia", "xianna", "rachelle", "danica", "divine", "jasmine",
  "shaira", "lianne", "maria", "ma.", "anna", "angela", "bea", "camille", "claire",
  "cristina", "diana", "elaine", "erika", "grace", "hannah", "irish", "jenny",
  "jessica", "joyce", "karen", "kyla", "lara", "louise", "mae", "mica", "nicole",
  "paula", "princess", "queen", "rose", "sarah", "sheila", "stephanie", "trisha",
]);

function splitName(fullName: string): { first: string; middle: string; last: string } {
  const tokens = fullName.trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return { first: tokens[0] ?? "Student", middle: "", last: "" };
  const last = tokens[tokens.length - 1];
  const middleIdx = tokens.findIndex((t, i) => i > 0 && i < tokens.length - 1 && /^[A-Za-z]\.?$/.test(t));
  if (middleIdx > 0) {
    return {
      first: tokens.slice(0, middleIdx).join(" "),
      middle: tokens[middleIdx].replace(/\.$/, ""),
      last,
    };
  }
  if (tokens.length >= 3) {
    return { first: tokens.slice(0, -2).join(" "), middle: tokens[tokens.length - 2], last };
  }
  return { first: tokens[0], middle: "", last };
}

function hashSeed(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) h = (h * 31 + input.charCodeAt(i)) >>> 0;
  return h;
}

function buildFallbackProfile(studentId: string, fullName: string): DemoLifeProfile {
  const h = hashSeed(studentId);
  const { first, middle, last } = splitName(fullName);
  const firstWord = (first.split(/\s+/)[0] ?? "").toLowerCase();
  const sex: "male" | "female" = FEMALE_FIRST_HINTS.has(firstWord) ? "female" : h % 2 === 0 ? "male" : "female";
  const town = TOWNS[h % TOWNS.length];
  const year = 2002 + (h % 3);
  const month = String((h % 12) + 1).padStart(2, "0");
  const day = String(((h >> 3) % 27) + 1).padStart(2, "0");
  const batchMatch = studentId.match(/^(\d{2})-/);
  const batch = batchMatch ? `20${batchMatch[1]}` : "2023";
  const phoneSuffix = String(1000000 + (h % 8999999));
  const homeSuffix = String(1000000 + ((h + 137) % 8999999));
  const guardianFirst = sex === "female" ? "Maribel" : "Danilo";
  const guardianLast = last || "Dela Cruz";
  const guardianName = `${guardianFirst} ${guardianLast}`;

  return {
    first_name: first,
    middle_name: middle,
    last_name: last,
    student_batch: batch,
    student_class: "Old Student",
    sex,
    province_origin: "PANGASINAN",
    nationality: "Filipino",
    religion: RELIGIONS[h % RELIGIONS.length],
    date_of_birth: `${year}-${month}-${day}`,
    place_of_birth: `${town.city}, PANGASINAN`,
    civil_status: "single",
    birth_order: ORDERS[h % ORDERS.length],
    lrn: `1016${String(10000000 + (h % 89999999))}`,
    mother_tongue: h % 2 === 0 ? "Filipino" : "Pangasinan",
    address_region: "REGION I",
    address_province: "PANGASINAN",
    address_city: town.city,
    address_zip: town.zip,
    address_barangay: town.barangay,
    address_street: `${town.street}, ${town.barangay}`,
    phone: `0917${phoneSuffix}`,
    home_phone: `0918${homeSuffix}`,
    guardian_name: guardianName,
    guardian_phone: `0918${homeSuffix}`,
    guardian_relationship: sex === "female" ? "Mother" : "Father",
    guardian_job: JOBS[h % JOBS.length],
    emergency_contact_name: guardianName,
    emergency_contact_phone: `0918${homeSuffix}`,
    financial_source: FINANCIALS[h % FINANCIALS.length],
  };
}

export async function backfillDemoLifeData(client: Client): Promise<number> {
  const rows = await client.query<{ student_id: string; name: string; email: string }>(
    `SELECT student_id, name, email
     FROM students
     WHERE email ILIKE '%@psu.example'
        OR email ILIKE '%@internet.test'
        OR email ILIKE '%@demo.invalid'
        OR student_id LIKE 'DEMO-%'
     ORDER BY student_id ASC`
  );

  let updated = 0;
  for (const row of rows.rows) {
    const p = FEATURED_DEMO_PROFILES[row.student_id] ?? buildFallbackProfile(row.student_id, row.name);
    const composedAddress = composePhilippineAddress({
      street: p.address_street,
      barangay: p.address_barangay,
      city: p.address_city,
      province: p.address_province,
      zip: p.address_zip,
      region: p.address_region,
    });

    await client.query(
      `UPDATE students SET
         first_name = $2,
         middle_name = $3,
         last_name = $4,
         suffix = COALESCE($5, suffix),
         student_batch = $6,
         student_class = $7,
         sex = COALESCE(sex, $8),
         province_origin = $9,
         nationality = $10,
         religion = $11,
         date_of_birth = $12::date,
         place_of_birth = $13,
         civil_status = $14,
         birth_order = $15,
         lrn = $16,
         mother_tongue = $17,
         address_region = $18,
         address_province = $19,
         address_city = $20,
         address_zip = $21,
         address_barangay = $22,
         address_street = $23,
         current_address = $24,
         home_address = $24,
         phone = COALESCE(NULLIF(TRIM(phone), ''), $25),
         home_phone = $26,
         guardian_name = $27,
         guardian_phone = $28,
         guardian_relationship = $29,
         guardian_job = $30,
         guardian_address_region = $18,
         guardian_address_province = $19,
         guardian_address_city = $20,
         guardian_address_zip = $21,
         guardian_address_barangay = $22,
         guardian_address_street = $23,
         emergency_contact_name = COALESCE(NULLIF(TRIM(emergency_contact_name), ''), $31),
         emergency_contact_phone = COALESCE(NULLIF(TRIM(emergency_contact_phone), ''), $32),
         emergency_contact_address = $24,
         financial_source = $33
       WHERE student_id = $1`,
      [
        row.student_id,
        p.first_name,
        p.middle_name || null,
        p.last_name || null,
        p.suffix ?? null,
        p.student_batch,
        p.student_class,
        p.sex,
        p.province_origin,
        p.nationality,
        p.religion,
        p.date_of_birth,
        p.place_of_birth,
        p.civil_status,
        p.birth_order,
        p.lrn,
        p.mother_tongue,
        p.address_region,
        p.address_province,
        p.address_city,
        p.address_zip,
        p.address_barangay,
        p.address_street,
        composedAddress,
        p.phone,
        p.home_phone,
        p.guardian_name,
        p.guardian_phone,
        p.guardian_relationship,
        p.guardian_job,
        p.emergency_contact_name,
        p.emergency_contact_phone,
        p.financial_source,
      ]
    );
    updated += 1;
  }
  return updated;
}

async function main() {
  const connectionString = process.env.DATABASE_PUBLIC_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_PUBLIC_URL or DATABASE_URL is required.");
  }
  const url = new URL(connectionString);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isLocal = ["localhost", "127.0.0.1", "::1", "db"].includes(host);

  const client = new Client({
    connectionString,
    ssl: isLocal ? false : buildSsl(connectionString),
    options: PH_PG_OPTIONS,
  });
  await client.connect();
  try {
    const count = await backfillDemoLifeData(client);
    console.log(`Updated PSU Student Master File demo data for ${count} demo/showcase student account(s).`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("DEMO LIFE DATA BACKFILL ERROR:", err);
    process.exitCode = 1;
  });
}
