// Is a federal award recipient a natural person? The federal contractor
// report (src/tools/contractor-report-kit.js) is for organizations: a search
// that reads as an individual, or as a sole proprietor registered under their
// own name, is refused before payment, and no record that reads as one is
// listed beside the organization that was asked for.
//
// The award data does not settle it alone. It labels some recipients
// "individuals" (assistance and payment records; these carry no UEI), but a
// sole proprietor who registered to take contracts reads there as a small
// business like any other, under a name such as "SURNAME, GIVEN M.". So the
// rule reads three things, all of them free and read before any payment is
// taken (the query text; the recipient search and each matched profile, which
// the kit reads before its settle point):
//
//   1. THE DATA'S OWN LABEL. A profile whose business types include
//      "individuals" is an individual, whatever its name.
//   2. THE SHAPE OF THE NAME (nameShape):
//        "organization"  it carries a word an organization's name carries (a
//                        legal suffix such as Inc, LLC or Corp, or a word
//                        such as University, Services, Associates, Bank), or
//                        a number;
//        "person"        "SURNAME, GIVEN" with nothing after it but a middle
//                        name, an initial or a suffix (Jr, III, Esq, MD); or
//                        two to four words of letters that open with a
//                        common given name or a title (Dr, Mr, Ms), or end
//                        with a personal suffix; or such a name before "DBA";
//        "unclear"       anything else ("Lockheed Martin", "Raytheon").
//   3. WHAT ELSE THE RECORDS SAY (recipientVerdict), only for a name that is
//      not an organization's by its words:
//        - a person-shaped name is an individual unless the records say
//          organization: a corporate form among its business types (a
//          corporation, an LLC, a partnership, a nonprofit, a government or
//          a school), another name on its profile that is an organization's,
//          or an organization-named record that states it as its parent. A
//          sole proprietorship is never cleared this way.
//        - an unclear name is an organization unless its business types say
//          sole proprietorship and name no corporate form.
//
// It is deliberately conservative toward refusing: a person-shaped name with
// nothing in the records that says organization is treated as a person. The
// refusal is free, names nobody, and says how to proceed (ask with the
// organization's registered name or its UEI).
//
// No other same-name person is printed: records are merged only
// where the data links them (linkedUeis), and every list of similar names
// leaves out the records this rule reads as individuals.

/** Words that end a legal name. */
export const LEGAL_SUFFIXES = new Set(("INC INCORPORATED LLC LLP LLLP LP LTD LIMITED CORP CORPORATION CO COMPANY COMPANIES PLC PC PLLC PA GMBH AG SA SAS SARL BV NV PTY SRL SPA KK OY AB APS").split(" "));
/** Words an organization's name carries and a person's does not. A word
 *  that is also a common surname (Law, Church, Steel, Power, Court, Marine)
 *  is left out on purpose: "JOHN LAW" then reads as a person, and a firm of
 *  that shape is cleared by its records, not by the word. */
export const ORG_WORDS = new Set((
  "ASSOCIATES ASSOCIATION ASSN GROUP HOLDINGS HOLDING PARTNERS PARTNERSHIP ENTERPRISES ENTERPRISE INDUSTRIES INDUSTRY SYSTEMS SOLUTIONS "
  + "SERVICES SERVICE TECHNOLOGIES TECHNOLOGY TECH CONSULTING CONSULTANTS CONSTRUCTION CONTRACTING CONTRACTORS ENGINEERING ENGINEERS "
  + "LABORATORIES LABORATORY LABS UNIVERSITY COLLEGE SCHOOL SCHOOLS ACADEMY INSTITUTE FOUNDATION TRUST BANK BANCORP FUND FUNDS CAPITAL "
  + "FINANCIAL INSURANCE AGENCY AUTHORITY DEPARTMENT DEPT COUNTY TOWNSHIP VILLAGE BOROUGH TRIBE TRIBAL DISTRICT "
  + "COMMISSION COUNCIL COMMITTEE HOSPITAL CLINIC MEDICAL HEALTH HEALTHCARE PHARMACY CENTER CENTRE MINISTRIES SOCIETY CLUB "
  + "UNION COOPERATIVE COOP FARMS FARM RANCH DAIRY INTERNATIONAL GLOBAL NATIONAL AMERICAN AMERICA USA FEDERAL GOVERNMENT MANUFACTURING MFG "
  + "PRODUCTS SUPPLY SUPPLIES EQUIPMENT ELECTRIC ELECTRICAL PLUMBING MECHANICAL ROOFING TRUCKING TRANSPORT TRANSPORTATION LOGISTICS "
  + "AVIATION AEROSPACE DEFENSE MOTORS AUTO AUTOMOTIVE REALTY PROPERTIES PROPERTY DEVELOPMENT DESIGN ARCHITECTS MEDIA "
  + "COMMUNICATIONS NETWORKS SOFTWARE DATA RESEARCH SCIENCES SCIENCE LEGAL FIRM OFFICE OFFICES RESTAURANT HOTEL "
  + "STUDIO STUDIOS PRODUCTIONS PUBLISHING ENERGY OIL PETROLEUM MINING CHEMICAL PHARMA PHARMACEUTICALS "
  + "SECURITY PROTECTION JANITORIAL CLEANING LANDSCAPING MAINTENANCE REPAIR RENTAL RENTALS LEASING DISTRIBUTORS DISTRIBUTION "
  + "WHOLESALE RETAIL TRADING IMPORTS EXPORTS VENTURES VENTURE BROTHERS BROS SONS LIBRARY MUSEUM HOUSING AIRLINES AIRWAYS RAILROAD "
  + "RAILWAY UTILITIES UTILITY SEWER POLICE SHERIFF ARMY NAVY UNIVERSIDAD MUNICIPALITY PROVINCE MINISTRY EMBASSY "
  + "FOODS FOOD BAKERY CAFE AIRCRAFT BUILDERS HOMES LUMBER PRINTING GRAPHICS TOOLS INSTRUMENTS ELECTRONICS OPTICS PUMPS VALVES MACHINE "
  + "MACHINERY FABRICATION WELDING PAVING EXCAVATING DRILLING TOWING FREIGHT STORAGE TRAVEL TOURS STAFFING TRAINING EDUCATION DENTAL "
  + "THERAPY NURSING HOSPICE FITNESS APPAREL TEXTILES FURNITURE INTERIORS FLOORING PAINTING"
).split(" "));
const TITLES = new Set(["DR", "MR", "MRS", "MS", "MISS", "PROF", "REV", "HON", "SGT", "CAPT", "LT", "COL", "MAJ"]);
const PERSONAL_SUFFIXES = new Set(["JR", "SR", "II", "III", "IV", "V", "2ND", "3RD", "4TH", "ESQ", "ESQUIRE", "MD", "DO", "DDS", "DMD", "DVM", "PHD", "RN", "CPA", "PE", "JD"]);
// Common given names in US records. Only the first word of a name written
// given-name first is read against it; "SURNAME, GIVEN" needs no list. Names
// that are as often a company's first word (a place, a gem, a month) are left
// out, so "AUSTIN POWDER" reads as unclear, not as a person.
export const GIVEN_NAMES = new Set((
  "AARON ADAM ADRIAN ALAN ALBERT ALEX ALEXANDER ALEXIS ALFRED ALICE ALICIA ALLEN ALLISON AMANDA AMY ANA ANDREA ANDREW ANGELA "
  + "ANITA ANN ANNA ANNE ANNETTE ANNIE ANTHONY ANTONIO ARTHUR ASHLEY AUDREY BARBARA BARRY BECKY BENJAMIN BERNARD BETH BETTY "
  + "BEVERLY BILL BILLY BOB BOBBY BONNIE BRAD BRADLEY BRANDON BRENDA BRENT BRETT BRIAN BRITTANY BRUCE BRYAN CALVIN CARL CARLA CARLOS CARMEN "
  + "CAROL CAROLINE CAROLYN CARRIE CATHERINE CATHY CHAD CHARLES CHARLIE CHARLOTTE CHERYL CHRIS CHRISTIAN CHRISTINA CHRISTINE CHRISTOPHER "
  + "CINDY CLARENCE CLAUDIA CLIFFORD CODY COLIN CONNIE CRAIG CURTIS CYNTHIA DALE DAN DANA DANIEL DANIELLE DANNY DARLENE "
  + "DARRELL DARREN DAVE DAVID DEAN DEBBIE DEBORAH DEBRA DENISE DENNIS DEREK DIANA DIANE DON DONALD DONNA DORIS DOROTHY DOUG DOUGLAS "
  + "DUANE DUSTIN DWAYNE DWIGHT DYLAN EARL ED EDDIE EDGAR EDITH EDNA EDUARDO EDWARD EDWIN EILEEN ELAINE ELEANOR ELIZABETH ELLEN EMILY EMMA "
  + "ERIC ERICA ERIK ERIN ERNEST ESTHER ETHAN EUGENE EVA EVAN EVELYN FLORENCE FRANCES FRANCIS FRANCISCO FRANK FRANKLIN FRED FREDERICK GABRIEL "
  + "GAIL GARY GENE GEOFFREY GEORGE GERALD GINA GLADYS GLEN GLENN GLORIA GORDON GREG GREGORY HAROLD HARRY HEATHER HEIDI HELEN HENRY "
  + "HERBERT HOWARD IAN IRENE ISAAC IVAN JACK JACKIE JACOB JACQUELINE JAIME JAMES JAMIE JANE JANET JANICE JARED JASMINE JASON JAVIER "
  + "JAY JEAN JEANETTE JEANNE JEFF JEFFERY JEFFREY JENNIFER JENNY JEREMY JERRY JESSE JESSICA JESUS JILL JIM JIMMY JOAN JOANN JOANNE JOE JOEL "
  + "JOHN JOHNNY JON JONATHAN JORGE JOSE JOSEPH JOSHUA JOYCE JUAN JUANITA JUDITH JUDY JULIA JULIAN JULIE JUSTIN KAREN KARL KATE "
  + "KATHERINE KATHLEEN KATHRYN KATHY KATIE KAYLA KEITH KELLY KEN KENNETH KERRY KEVIN KIM KIMBERLY KRISTEN KRISTIN KURT KYLE LARRY "
  + "LAURA LAUREN LAURIE LAWRENCE LEAH LEE LEO LEON LEONARD LEROY LESLIE LEWIS LILLIAN LINDA LISA LLOYD LOIS LORI LORRAINE LOUIS LOUISE "
  + "LUCY LUIS LUKE LYNN MANUEL MARC MARCIA MARCUS MARGARET MARIA MARIAN MARIE MARILYN MARIO MARION MARJORIE MARK MARLENE MARSHA "
  + "MARTHA MARTIN MARVIN MARY MATT MATTHEW MAUREEN MEGAN MELANIE MELISSA MELVIN MICHAEL MICHELE MICHELLE MIGUEL MIKE MILDRED MILTON "
  + "MITCHELL MONICA MORGAN NANCY NATALIE NATHAN NATHANIEL NEIL NICHOLAS NICOLE NORMA NORMAN OLIVIA OSCAR PAMELA PATRICIA PATRICK PAUL PAULA "
  + "PEDRO PEGGY PETER PHILIP PHILLIP PHYLLIS RACHEL RALPH RAMON RANDALL RANDY RAUL RAY RAYMOND REBECCA REGINA REGINALD RENEE "
  + "RICARDO RICHARD RICK RICKY RITA ROBERT ROBERTA ROBERTO ROBIN RODNEY ROGER RON RONALD RONNIE ROSA ROSS ROY RUBEN RUSSELL "
  + "RUTH RYAN SALLY SAM SAMANTHA SAMUEL SANDRA SARA SARAH SCOTT SEAN SERGIO SETH SHANE SHANNON SHARON SHAWN SHEILA SHELLY SHERRY SHIRLEY "
  + "SIDNEY STACY STANLEY STEPHANIE STEPHEN STEVE STEVEN STUART SUSAN SUZANNE SYLVIA TAMARA TAMMY TANYA TARA TED TERESA TERRI TERRY "
  + "THELMA THEODORE THERESA THOMAS TIFFANY TIM TIMOTHY TINA TODD TOM TOMMY TONY TONYA TRACY TRAVIS TREVOR TYLER VALERIE VANESSA "
  + "VERONICA VICKI VICTOR VICTORIA VINCENT VIRGINIA VIVIAN WALTER WANDA WARREN WAYNE WENDY WESLEY WILLIAM WILLIE WILMA YOLANDA "
  + "YVONNE ZACHARY"
).split(" "));

/** Business types of the award data that name a corporate form. */
export const ORG_FORM_TYPES = new Set([
  "corporate_entity_not_tax_exempt", "corporate_entity_tax_exempt", "limited_liability_corporation", "subchapter_s_corporation",
  "partnership_or_limited_liability_partnership", "nonprofit", "higher_education", "government", "national_government",
  "regional_and_state_government", "regional_organization", "local_government", "indian_native_american_tribal_government",
  "authorities_and_commissions", "interstate_entity", "us_territory_or_possession", "foreign_government", "international_organization",
  "public_institution_of_higher_education", "private_institution_of_higher_education", "school_of_forestry", "veterinary_college",
  "community_development_corporations", "educational_institution", "foundation", "hospital", "airport_authority", "port_authority",
  "transit_authority", "housing_authorities_public_tribal", "council_of_governments", "planning_commission", "federal_agency",
]);
export const INDIVIDUAL_TYPE = "individuals";
export const SOLE_PROPRIETOR_TYPE = "sole_proprietorship";

const flat = (name) => String(name ?? "").normalize("NFKD").replace(/\p{M}+/gu, "").toUpperCase();
const wordsOf = (text) => text.replace(/[.']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
const isWord = (w) => /^\p{L}[\p{L}-]*$/u.test(w);

// A run of words that reads as one person's names: letters only, at most
// `max` words, every word after the first a name or a single initial.
const personWords = (words, max) => words.length >= 1 && words.length <= max && words.every(isWord);

const NAME_MAX_CHARS = 300; // a registered name is far shorter; the rest is not read

/** "organization", "person" or "unclear": what a name reads as by its words
 *  alone (see the header). */
export function nameShape(name) {
  const text = flat(name).slice(0, NAME_MAX_CHARS).replace(/\s+/g, " ").trim();
  if (!text) return "unclear";
  // "JANE DOE DBA DOE SERVICES": the registrant is whoever stands before DBA.
  // (Found by its marker and cut there, so the text is read in one pass.)
  const dba = /[ ,](?:D ?\/? ?B ?\/? ?A|DOING BUSINESS AS)(?![\p{L}\p{N}])/u.exec(text);
  const registrant = dba ? text.slice(0, dba.index).replace(/(?<![ ,])[ ,]+$/, "") : "";
  if (registrant && nameShape(registrant) === "person") return "person";
  let words = wordsOf(text);
  if (!words.length) return "unclear";
  if (words.some((w) => LEGAL_SUFFIXES.has(w) || ORG_WORDS.has(w))) return "organization";
  const suffixed = words.length > 1 && PERSONAL_SUFFIXES.has(words.at(-1));
  if (suffixed) words = words.slice(0, -1);
  if (words.some((w) => /\p{N}/u.test(w))) return "organization";
  // "SURNAME, GIVEN & GIVEN": a couple under one surname.
  const couple = /^([^,&]+),([^,&]+)(?:&|\bAND\b)([^,&]+)$/.exec(text);
  if (couple && personWords(wordsOf(couple[1]), 3) && [couple[2], couple[3]].every((p) => personWords(wordsOf(p), 2))) return "person";
  // An ampersand or "and" joins partners or a couple: two given names read
  // as people ("JOHN AND MARY DOE"), anything else as a firm.
  if (/&/.test(text) || words.includes("AND")) {
    const at = words.indexOf("AND");
    const parts = /&/.test(text) ? text.split("&").map(wordsOf) : [words.slice(0, at), words.slice(at + 1)];
    return parts.length === 2 && parts.every((p) => p.length && GIVEN_NAMES.has(p[0]) && personWords(p, 3)) ? "person" : "unclear";
  }
  // "SURNAME, GIVEN [MIDDLE]": one comma, one to three surname words before
  // it ("DE LA CRUZ"), one to three names or initials after it.
  const commas = (text.match(/,/g) || []).length;
  if (commas >= 1) {
    const [before, ...rest] = text.split(",");
    const sur = wordsOf(before);
    let given = wordsOf(rest.join(" "));
    if (given.length > 1 && PERSONAL_SUFFIXES.has(given.at(-1))) given = given.slice(0, -1);
    if (commas === 1 && personWords(sur, 3) && personWords(given, 3)) return "person";
    // "DOE, JANE, MD" and "DOE, JR, JOHN": the extra part is a suffix.
    if (commas === 2 && personWords(sur, 3) && rest.some((p) => wordsOf(p).every((w) => PERSONAL_SUFFIXES.has(w))) && personWords(wordsOf(rest.join(" ")).filter((w) => !PERSONAL_SUFFIXES.has(w)), 3)) return "person";
    return "unclear";
  }
  const titled = words.length > 1 && TITLES.has(words[0]);
  if (titled) words = words.slice(1);
  if (words.length >= 2 && words.length <= 4 && personWords(words, 4) && (titled || suffixed || GIVEN_NAMES.has(words[0]))) return "person";
  return "unclear";
}

const typeSet = (types) => new Set((Array.isArray(types) ? types : []).map((t) => String(t ?? "").trim().toLowerCase()).filter(Boolean));

/**
 * Whether one recipient record is an individual (see the header).
 *   name            its registered name
 *   businessTypes   the award data's business types for it (null when its
 *                   profile was not read)
 *   aliasIsOrg      another name on its profile is an organization's
 *   parentOfOrg     an organization-named record states it as its parent
 * Answers { individual, reason }.
 */
export function recipientVerdict({ name, businessTypes = null, aliasIsOrg = false, parentOfOrg = false } = {}) {
  const types = typeSet(businessTypes);
  if (types.has(INDIVIDUAL_TYPE)) return { individual: true, reason: "typed-individual" };
  const shape = nameShape(name);
  if (shape === "organization") return { individual: false, reason: "organization-name" };
  const sole = types.has(SOLE_PROPRIETOR_TYPE);
  const form = [...types].some((t) => ORG_FORM_TYPES.has(t));
  if (shape === "person") {
    if (sole) return { individual: true, reason: "sole-proprietor-under-own-name" };
    if (form) return { individual: false, reason: "corporate-form" };
    if (aliasIsOrg) return { individual: false, reason: "organization-alias" };
    if (parentOfOrg) return { individual: false, reason: "parent-of-organization" };
    return { individual: true, reason: businessTypes == null ? "person-name-unread-profile" : "person-name" };
  }
  if (sole && !form) return { individual: true, reason: "sole-proprietor" };
  return { individual: false, reason: "unclear-name" };
}

/**
 * The UEIs the award data itself links to `uei`, itself first: a record is
 * linked to another when one states the other as a parent, or both state the
 * same parent (a record often lists itself among its parents; that is not a
 * link). `parentsOf` maps a UEI to the parent UEIs its profile states. A
 * shared name is never a link.
 */
export function linkedUeis(uei, candidates, parentsOf) {
  const all = [...new Set([uei, ...(candidates || [])].filter(Boolean))];
  const parents = (u) => new Set([...(parentsOf?.get?.(u) || [])].filter((p) => p && p !== u));
  const linked = (a, b) => {
    const pa = parents(a), pb = parents(b);
    if (pa.has(b) || pb.has(a)) return true;
    for (const p of pa) if (pb.has(p)) return true;
    return false;
  };
  const group = [uei];
  for (let k = 0; k < group.length; k++) {
    for (const u of all) if (!group.includes(u) && linked(group[k], u)) group.push(u);
  }
  return group;
}
