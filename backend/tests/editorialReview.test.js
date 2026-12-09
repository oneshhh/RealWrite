const test = require("node:test");
const assert = require("node:assert/strict");
const { extractModelJson, plainText, reviewHash, validateReview } = require("../services/editorialReview");

function sampleReview() {
  return {
    summary: "Clear overall, with a few areas to review.",
    scores: {
      grammar: { score: 90, reason: "A small number of grammar concerns." },
      readability: { score: 80, reason: "Some sentences are dense." },
      structure: { score: 80, reason: "The order is mostly logical." },
      tone: { score: 90, reason: "Tone is consistent." },
      repetition: { score: 80, reason: "A few ideas repeat." },
      briefCompliance: { score: 50, reason: "One requested point may be absent." }
    },
    issues: [
      {
        category: "grammar",
        severity: "minor",
        title: "Agreement",
        location: "Paragraph 1",
        originalExcerpt: "Writers is ready.",
        explanation: "The subject and verb may not agree.",
        recommendation: "Review the verb form for agreement."
      },
      {
        category: "grammar",
        severity: "major",
        title: "Fabricated quote should be removed",
        location: "Paragraph 1",
        originalExcerpt: "This is not in the article.",
        explanation: "A test issue with a fabricated excerpt.",
        recommendation: "Verify the passage against the submitted article."
      }
    ]
  };
}

test("plainText preserves article paragraph boundaries and strips markup", () => {
  assert.equal(plainText("<h1>Title</h1><p>First paragraph</p><p>Second<br>line</p>"), "Title\n\nFirst paragraph\n\nSecond\nline");
});

test("weighted score excludes brief compliance when no brief is available", () => {
  const review = validateReview(sampleReview(), "Writers is ready.", false);
  assert.equal(review.scores.briefCompliance.score, null);
  assert.equal(review.overallScore, 84);
  assert.equal(review.issues.length, 1);
  assert.equal(review.issues[0].originalExcerpt, "Writers is ready.");
  assert.match(review.scores.briefCompliance.reason, /no writing brief/i);
});

test("review hashes include the article and writing brief", () => {
  const first = reviewHash("Article A", "Brief A", "");
  assert.notEqual(first, reviewHash("Article B", "Brief A", ""));
  assert.notEqual(first, reviewHash("Article A", "Brief B", ""));
});

test("out-of-range category scores are rejected", () => {
  const invalid = sampleReview();
  invalid.scores.grammar.score = 101;
  assert.throws(() => validateReview(invalid, "Writers is ready.", true), /score outside the allowed range/i);
});

test("extracts JSON text from Cloudflare OpenAI-compatible chat responses", () => {
  const parsed = extractModelJson({
    choices: [{ message: { role: "assistant", content: JSON.stringify(sampleReview()) } }]
  });
  assert.equal(parsed.summary, sampleReview().summary);
  assert.equal(parsed.issues.length, 2);
});

test("extracts text-part arrays from compatible chat responses", () => {
  const parsed = extractModelJson({
    choices: [{ message: { content: [{ type: "text", text: JSON.stringify(sampleReview()) }] } }]
  });
  assert.equal(parsed.summary, sampleReview().summary);
});
