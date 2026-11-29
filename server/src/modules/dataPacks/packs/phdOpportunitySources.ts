import type { SystemDataPack } from "../catalog.js";

/**
 * Entry points and terminology for finding PhD positions and doctoral funding.
 * Every listing found through these entries is a lead until its official page
 * is checked. Changing `content` needs a new `content_version` and
 * `content_sha256` (the catalog test prints the hash it expects).
 */
const content = `
## 1. Recruitment and funding entry points

Official or institution-run portals. A listing here still has to be checked on the hiring institution's or funder's own page.

| Region | Entry point | URL | Kind |
|---|---|---|---|
| Europe | EURAXESS Jobs (European Commission) | https://euraxess.ec.europa.eu/jobs/search | Researcher and doctoral vacancies posted by institutions |
| Europe | Marie Skłodowska-Curie Actions — Doctoral Networks | https://marie-sklodowska-curie-actions.ec.europa.eu/ | Funded doctoral positions; recruitment is run by each network |
| Europe | European Research Council | https://erc.europa.eu/ | ERC grant holders hire doctoral researchers on their own institution pages |
| Europe | CORDIS (EU project results) | https://cordis.europa.eu/ | Find funded projects and host institutions, then check their vacancies |
| United Kingdom | UK Research and Innovation — studentships and doctoral training | https://www.ukri.org/ | Doctoral Training Partnerships (DTP) and Centres for Doctoral Training (CDT) |
| Germany | DAAD (German Academic Exchange Service) | https://www.daad.de/en/ | Scholarships and the PhDGermany position database |
| Netherlands | AcademicTransfer | https://www.academictransfer.com/ | Positions from Dutch universities and institutes |
| Norway | Jobbnorge | https://www.jobbnorge.no/ | Recruitment system used by Norwegian universities |
| France | ADUM | https://adum.fr/ | Doctoral school portal: thesis offers and contrats doctoraux |
| Switzerland | ETH Zurich jobs | https://jobs.ethz.ch/ | ETH doctoral positions |
| Switzerland | EPFL doctoral school | https://www.epfl.ch/education/phd/ | EPFL doctoral programmes and admission rounds |
| China | 中国研究生招生信息网 (CHSI) | https://yz.chsi.com.cn/ | National graduate admission information; schools publish 博士招生简章 |
| China | China Scholarship Council (CSC) | https://www.csc.edu.cn/ | Government scholarships, including joint and full doctoral study abroad |
| Hong Kong | Hong Kong PhD Fellowship Scheme (Research Grants Council) | https://cerg1.ugc.edu.hk/hkpfs/ | Fellowship applications go through participating universities |
| Japan | JSPS | https://www.jsps.go.jp/english/ | Research fellowships for doctoral students (DC) |
| Japan | Study in Japan (MEXT scholarships) | https://www.studyinjapan.go.jp/en/ | Government scholarships for research students |
| United States | NSF Graduate Research Fellowship Program | https://www.nsfgrfp.org/ | Portable fellowship; admission is still per university |
| United States | Fulbright Foreign Student Program | https://foreign.fulbrightonline.org/ | Applications go through each country's Fulbright commission or US embassy |

Aggregators — use only for leads; never treat their dates, funding or status as verified:

- FindAPhD (https://www.findaphd.com/), jobs.ac.uk (https://www.jobs.ac.uk/), Academic Positions (https://academicpositions.com/), ScholarshipDb and similar lists.
- Lab, supervisor and social-media posts: a lead until the institution's own vacancy or admission page confirms it.

## 2. School and department entry points

Where an institution usually publishes what you need, and what to check there:

- **Graduate school / doctoral school page** — programme list, admission rounds, application portal, general eligibility (degree, language tests), application fee and fee waivers.
- **Department or institute page** — "PhD programme", "doctoral studies", "open positions", "vacancies", "join us"; research groups and supervisors; department-specific deadlines.
- **Institution vacancies page** — in employment-based systems (Netherlands, Nordic countries, Germany, Switzerland and others) a PhD is a job: check the vacancy page for salary, contract length and the published deadline precision.
- **Funding / scholarships page** — studentships, tuition waivers, stipend amounts, eligibility by nationality or fee status, and whether the funding is applied for separately or comes with admission.
- **Supervisor page** — current openings and whether to contact the supervisor before applying (common for UK, Australia, Hong Kong, China, Japan).
- **Doctoral training programme page** (DTP, CDT, Graduate School cluster, Doctoral Network) — joint call, project list, single deadline across partners.

Look for the official domain of the institution or funder. A page on another domain, a cached copy or a PDF without a date is not an official confirmation of the current round.

## 3. Regional position and funding terms

| Region | Terms you will see | Meaning to check |
|---|---|---|
| United Kingdom | studentship, DTP, CDT, home / international fee status, stipend, self-funded, "funded for home students only" | Whether the stipend and full fees cover the applicant's fee status |
| Ireland | PhD scholarship, Research Ireland / Government of Ireland postgraduate scholarship | Applied for separately or with admission |
| Germany | Promotion, Doktorand/in, wissenschaftliche/r Mitarbeiter/in, TV-L E13 (e.g. 65%), Graduiertenkolleg, Stipendium | Employment contract versus scholarship; share of a full-time salary |
| Austria / Switzerland | Doktorand/in, Doktoratsstelle, Assistenzstelle, Doktoratsprogramm | Employment terms and the programme's admission round |
| Netherlands | PhD candidate, promovendus, promotietraject, CAO salary scale | A four-year employment position; closing date on the vacancy |
| Belgium | doctoraatsbursaal / bursaal, FWO, FNRS, mandat d'aspirant | Scholarship or mandate funded by a research council |
| Sweden | doktorand, doktorandtjänst, utbildning på forskarnivå, "anställning som doktorand" | Employed doctoral position; closing date (sista ansökningsdag) |
| Denmark | ph.d.-stipendium, ph.d.-studerende, "3-year PhD" or "4+4" | Salaried; application deadline in Danish time |
| Norway | stipendiat, doktorgradsstipendiat | Salaried fixed-term position on Jobbnorge |
| Finland | väitöskirjatutkija, doctoral researcher, tohtorikoulutettava | Employment or grant-funded; doctoral programme call |
| France | contrat doctoral, école doctorale, CIFRE, sujet de thèse, allocation | Funded three-year contract; school-specific selection calendar |
| Italy | dottorato di ricerca, bando, borsa di studio, posto senza borsa | Annual call; whether a place is with or without a scholarship |
| Spain | contrato predoctoral, FPI, FPU, programa de doctorado | Predoctoral contract funded by a project or a national call |
| Portugal | bolsa de doutoramento, FCT | National studentship call or project position |
| United States | PhD admission, assistantship (RA / TA), fellowship, stipend, tuition remission, application fee waiver, GRE optional | Funding packages usually come with admission; department deadline |
| Canada | graduate admission, funding package, NSERC / SSHRC / CIHR awards, supervisor acceptance | Whether a supervisor must agree before admission |
| Australia / New Zealand | HDR (higher degree by research), RTP scholarship, expression of interest (EOI), candidature | Supervisor EOI first; scholarship rounds and international eligibility |
| China (mainland) | 博士研究生招生简章, 申请-考核制, 硕博连读, 直博生, 导师, 招生专业目录, 推免 | Admission mode, application window, supervisor quota |
| Hong Kong | PhD admission, Hong Kong PhD Fellowship Scheme (HKPFS), studentship (PGS) | Fellowship deadline usually precedes the university's own deadline |
| Taiwan | 博士班招生, 甄試, 獎學金 | Admission round and scholarship eligibility |
| Japan | 博士後期課程, 募集要項, 研究生, 指導教員, 国費留学生 (MEXT), 特別研究員 (DC) | Entrance exam schedule and prior contact with the supervisor |
| South Korea | 박사과정 모집, 대학원 입학, 장학금, GKS | Admission round; Global Korea Scholarship eligibility |
| Singapore | PhD admission, research scholarship, PGF / SINGA | Scholarship applied with admission or separately |

## 4. Search paths where no single portal covers the scope

- Canada: start with university graduate admissions and department funding pages. Check the relevant research council's eligibility and application route separately from admission.
- Australia and New Zealand: combine university HDR or doctoral project listings with graduate research scholarship pages. Check supervisor expression-of-interest requirements and the scholarship round separately.
- Across regions: follow institutional vacancy or programme pages, then linked lab or funder pages. Public professional-network listings can point to an institution or official vacancy; treat the listing as a lead and follow up at the institution.
- Recheck known institutions and prior rounds while searching beyond them for new groups and calls. An inaccessible listing is a coverage gap.

## 5. Verification reminders

- An opportunity is open only when its official page shows a current round with a closing date that has not passed, or states that it is open until filled.
- Record the deadline exactly as written, with its timezone (CET/CEST, GMT/BST, AoE, EST, 北京时间 …) and whether it is "received by" or "submitted by".
- Eligibility to confirm: prior degree, nationality or fee status, language tests, years since previous degree, and mobility rules (for example MSCA's rule on prior residence in the host country).
- Funding to confirm: amount or salary scale, duration, tuition coverage, and whether it is guaranteed, competitive or self-funded.
`.trim();

export const PHD_OPPORTUNITY_SOURCES: SystemDataPack = {
  id: "phd_opportunity_sources",
  title: "PhD opportunity sources: recruitment and funding entry points, school and department entry points, and regional position terms",
  content_version: "1",
  content_sha256: "7fa7ffdd4e8f4c44560bb7e3b18ea994306c8bd8a894237775234d6a21ef0c45",
  consumers: ["phd_application.assistant"],
  content,
};
