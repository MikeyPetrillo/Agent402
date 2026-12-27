// A tool of your own, loaded from a folder: OPERATOR_TOOLS_DIR=./examples/own-tools
export default {
  route: "POST /api/own/reverse-text", // POST or GET, then /api/own/ and the slug
  name: "Reverse text",
  slug: "reverse-text",
  category: "text",
  price: "$0.001",
  description: 'Reverse a string. Example: {"text":"abc"} gives {"reversed":"cba"}.',
  discovery: {
    bodyType: "json", // for a POST; a GET leaves it out
    input: { text: "abc" }, // the example a buyer is shown
    inputSchema: { properties: { text: { type: "string", description: "The text to reverse" } }, required: ["text"] },
    output: { example: { reversed: "cba" } },
  },
  handler: (input) => {
    // A thrown error with a 4xx statusCode is an answer the buyer is not charged for.
    if (typeof input.text !== "string") throw Object.assign(new Error('"text" is required'), { statusCode: 400 });
    return { reversed: [...input.text].reverse().join("") };
  },
};
