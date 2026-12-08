/**
 * Idempotent seed: safe to run repeatedly (everything is an upsert).
 *
 * Creates the study facility and the approved message bank. It deliberately
 * creates NO demo participants: enrol through the UI so randomisation, consent
 * and the WHO schedule are applied exactly as in production.
 *
 * Optional first admin account:
 *   SEED_ADMIN_USERNAME=... SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... npm run seed
 */
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

function segments(text) {
  const n = Array.from(text).length;
  const ucs2 = /[^\x20-\x7E\r\n]/.test(text);
  if (n === 0) return 0;
  if (ucs2) return n <= 70 ? 1 : Math.ceil(n / 67);
  return n <= 160 ? 1 : Math.ceil(n / 153);
}

async function main() {
  console.log("Seeding Maternal & Newborn Health reference data...");

  const facility = await prisma.facility.upsert({
    where: { code: "WUSH-001" },
    update: {},
    create: {
      name: "Wolkite University Specialized Hospital",
      code: "WUSH-001",
      woreda: "Wolkite Town",
      zone: "Gurage",
    },
  });

  const templates = [
    {
      code: "GA_W20_NUTRITION",
      stream: "educational",
      topic: "Nutrition & Iron Supplementation",
      gaFrom: 19,
      gaTo: 21,
      gainAm: "ጤና ይስጥልኝ! በእርግዝናዎ ወቅት የተመጣጠነ ምግብና የአይረን ክኒን መውሰድ እርስዎና ፅንሱ ጤናማ እንድትሆኑ ይረዳል።",
      lossAm: "ማስጠንቀቂያ፡ በአይረን የበለፀገ ምግብና ክኒን ካልወሰዱ ለደም ማነስና ለፅንሱ መቀንጨር ሊዳረጉ ይችላሉ።",
      gainEn: "Greetings! Eating nutritious meals and taking iron pills keeps you and your baby strong and healthy.",
      lossEn: "Warning: Skipping iron pills and proper nutrition increases risks of maternal anemia and complications.",
    },
    {
      code: "GA_W26_DANGER_SIGNS",
      stream: "educational",
      topic: "Pregnancy Danger Signs",
      gaFrom: 25,
      gaTo: 27,
      gainAm: "ማስታወሻ፡ እንደ ፅንሱ አለመንቀሳቀስ፣ ከፍተኛ ራስ ምታት ወይም ደም መፍሰስ ካጋጠመዎት በፍጥነት ወደ ጤና ጣቢያ ይሂዱ።",
      lossAm: "አስቸኳይ፡ የፅንስ እንቅስቃሴ መቀነስ ወይም ደም መፍሰስ ካዩ ወዲያው ካልታከሙ የፅንስ ህይወት አደጋ ላይ ሊወድቅ ይችላል።",
      gainEn: "Reminder: Contact your clinic immediately if you notice reduced baby movement, bleeding or severe headache.",
      lossEn: "Urgent: Ignoring reduced baby movement or vaginal bleeding can lead to severe life-threatening emergencies.",
    },
    {
      code: "PNC_D03_BREASTFEEDING",
      stream: "educational",
      topic: "Exclusive Breastfeeding & Newborn Care",
      pncFrom: 3,
      pncTo: 5,
      gainAm: "እንኳን ደስ አልዎት! አዲስ ለተወለደው ህፃን የጡት ወተት ብቻ መስጠት በሽታ የመከላከል አቅሙን ያሳድጋል።",
      lossAm: "አስታውሱ፡ በመጀመሪያዎቹ ወራት ከእናት ጡት ወተት ውጪ ውሃ ወይም ምግብ መስጠት ህፃኑን ለከባድ ተቅማጥ ያጋልጣል።",
      gainEn: "Congratulations! Giving only breast milk provides all nutrients and antibodies your baby needs.",
      lossEn: "Caution: Giving water or unprescribed fluids to newborns exposes them to dangerous diarrheal infections.",
    },
    {
      code: "ANC_REMINDER_72H",
      stream: "anc_reminder",
      topic: "72-Hour Antenatal Checkup Reminder",
      gainAm: "ማስታወሻ፡ የቅድመ ወሊድ ክትትል ቀጠሮዎ በቅርቡ ነው። በሰዓቱ መገኘትዎ ጤናማ እርግዝና እንዲኖርዎት ያግዛል።",
      lossAm: "አስፈላጊ፡ የቅድመ ወሊድ ቀጠሮዎን ካላከበሩ የእርስዎና የልጅዎ ጤና ምርመራ ሳይደረግለት ይቀራል።",
      gainEn: "Reminder: Your antenatal checkup is in 3 days. Attending helps ensure a safe, monitored pregnancy.",
      lossEn: "Important: Missing your scheduled antenatal visit leaves potential complications undetected.",
    },
    {
      code: "PNC_REMINDER_72H",
      stream: "pnc_reminder",
      topic: "72-Hour Postnatal Checkup Reminder",
      gainAm: "ማስታወሻ፡ የድህረ ወሊድ ክትትል ቀጠሮዎ በቅርቡ ነው። በሰዓቱ መገኘት የእርስዎንና የልጅዎን ጤና ይጠብቃል።",
      lossAm: "አስፈላጊ፡ የድህረ ወሊድ ቀጠሮዎን ካላከበሩ የእርስዎና የልጅዎ የጤና ችግሮች ሳይታወቁ ሊቀሩ ይችላሉ።",
      gainEn: "Reminder: Your postnatal checkup is in 3 days. Attending keeps you and your baby healthy.",
      lossEn: "Important: Missing your postnatal checkup can leave problems for you or your baby undetected.",
    },
    {
      code: "RESCHEDULE_MISSED_APT",
      stream: "reschedule",
      topic: "Missed Appointment Rescheduling Follow-up",
      gainAm: "ያለፈውን የጤና ቀጠሮዎን አላገኙም። እባክዎ በአቅራቢያዎ ወደሚገኘው ጤና ጣቢያ በመሄድ አዲስ የቀጠሮ ቀን ያስይዙ።",
      lossAm: "ያመለጣችሁን ቀጠሮ በአስቸኳይ ካላደሱ የሚፈለገውን ክትትል ሳያገኙ እንዳይቀሩ ስጋት አለ።",
      gainEn: "You missed your recent clinic visit. Please visit your health center to book a new appointment.",
      lossEn: "Do not leave missed checkups unresolved. Please rebook immediately at your health facility.",
    },
  ];

  for (const t of templates) {
    const tpl = await prisma.messageTemplate.upsert({
      where: { code: t.code },
      update: {},
      create: {
        code: t.code,
        stream: t.stream,
        topic: t.topic,
        gaFromWeeks: t.gaFrom ?? null,
        gaToWeeks: t.gaTo ?? null,
        pncDayFrom: t.pncFrom ?? null,
        pncDayTo: t.pncTo ?? null,
        approvalStatus: "approved",
        createdBy: "seed",
        approvedBy: "seed (protocol-approved message bank)",
      },
    });

    const variants = [
      ["am", "gain", t.gainAm],
      ["am", "loss", t.lossAm],
      ["en", "gain", t.gainEn],
      ["en", "loss", t.lossEn],
    ];
    for (const [language, framing, body] of variants) {
      await prisma.templateVariant.upsert({
        where: { templateId_language_framing: { templateId: tpl.id, language, framing } },
        update: {},
        create: { templateId: tpl.id, language, framing, body, segmentCount: segments(body) },
      });
    }
  }

  const { SEED_ADMIN_USERNAME, SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD } = process.env;
  if (SEED_ADMIN_USERNAME && SEED_ADMIN_EMAIL && SEED_ADMIN_PASSWORD) {
    if (SEED_ADMIN_PASSWORD.length < 10) throw new Error("SEED_ADMIN_PASSWORD must be at least 10 characters.");
    await prisma.user.upsert({
      where: { username: SEED_ADMIN_USERNAME },
      update: {},
      create: {
        username: SEED_ADMIN_USERNAME,
        email: SEED_ADMIN_EMAIL,
        fullName: SEED_ADMIN_USERNAME,
        role: "ADMIN",
        password: await bcrypt.hash(SEED_ADMIN_PASSWORD, 12),
        facilityId: facility.id,
      },
    });
    console.log(`Admin user "${SEED_ADMIN_USERNAME}" ensured.`);
  }

  console.log(`Seed complete: facility ${facility.code}, ${templates.length} templates.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
