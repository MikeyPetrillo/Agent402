// Where OpenAI and Anthropic serve their models: each company's own published
// list, as ISO 3166-1 codes, with the page it was read from and the day it was
// read. Data only; src/provider-regions.js applies it. To refresh a list, read
// its page again, replace the codes and the date, and run
// scripts/test-provider-regions.js (it holds the counts below to the codes).

const codes = (text) => Object.freeze(text.trim().split(/\s+/));

export const PROVIDER_REGION_LISTS = Object.freeze({
  openai: Object.freeze({
    name: "OpenAI",
    url: "https://developers.openai.com/api/docs/supported-countries",
    readAt: "2026-12-04",
    entries: 208, // names on the page
    supported: codes(`
  AD AE AF AG AL AM AO AR AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BR BS BT BW BZ CA CD CF CG
  CH CI CL CM CO CR CV CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FO FR GA GB GD GE GF GH GL GM GN
  GP GQ GR GT GW GY HN HR HT HU ID IE IL IN IQ IS IT JM JO JP KE KG KH KI KM KN KR KW KY KZ LA LB LC LI LK
  LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MQ MR MT MU MV MW MX MY MZ NA NC NE NG NI NL NO NP NR
  NZ OM PA PE PF PG PH PK PL PM PS PT PW PY QA RE RO RS RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS
  ST SV SZ TD TF TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VN VU WF WS YE YT ZA ZM ZW
    `),
    // The page lists territories by name, so a territory it leaves out is not
    // served. These are parts of a listed country rather than territories
    // beside it, and follow that country.
    partOf: Object.freeze({ US: codes("AS GU MP PR UM VI"), NL: codes("BQ"), AU: codes("CC CX HM NF"), NO: codes("BV") }),
    // "Ukraine (with certain exceptions)": the page names none.
    exceptRegions: Object.freeze([]),
  }),
  anthropic: Object.freeze({
    name: "Anthropic",
    url: "https://www.anthropic.com/legal/supported-regions",
    readAt: "2026-12-04",
    effective: "2026-11-12",
    entries: 185,
    supported: codes(`
  AD AE AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BN BO BR BS BT BW BZ CA CD CF CG CH CI CL CM CO
  CR CV CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FR GA GB GD GE GH GM GN GQ GR GT GW GY HN HR HT
  HU ID IE IL IN IQ IS IT JM JO JP KE KG KH KI KM KN KR KW KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME
  MG MH MK ML MN MR MT MU MV MW MX MY MZ NA NE NG NI NL NO NP NR NZ OM PA PE PG PH PK PL PS PT PW PY QA RO
  RS RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SZ TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US
  UY UZ VA VC VN VU WS ZA ZM ZW
    `),
    // "Territories and dependencies of a listed country are also supported."
    partOf: Object.freeze({
      US: codes("AS GU MP PR UM VI"),
      GB: codes("AI BM FK GG GI GS IM IO JE KY MS PN SH TC VG"),
      FR: codes("BL GF GP MF MQ NC PF PM RE TF WF YT"),
      NL: codes("AW BQ CW SX"),
      DK: codes("FO GL"),
      FI: codes("AX"),
      NO: codes("BV SJ"),
      AU: codes("CC CX HM NF"),
      NZ: codes("CK NU TK"),
    }),
    // "Ukraine (except Crimea, Donetsk, Kherson, Luhansk, and Zaporizhzhia
    // regions)", as ISO 3166-2 codes (Crimea and Sevastopol are two).
    exceptRegions: codes("UA-09 UA-14 UA-23 UA-40 UA-43 UA-65"),
  }),
});

/** Every ISO 3166-1 code, and XK (Kosovo) as geolocation writes it. A value
 *  outside this list is not a place and proves no location. */
export const PLACE_CODES = codes(`
  AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY
  BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK
  FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR
  IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK
  ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM
  PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF
  TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW
`);
