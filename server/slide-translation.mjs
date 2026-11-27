export const SLIDE_TRANSLATION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["blocks"],
  properties: {
    blocks: {
      type: "array",
      minItems: 0,
      maxItems: 120,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "x",
          "y",
          "width",
          "height",
          "text",
          "fontSize",
          "color",
          "background",
          "bold",
          "align",
        ],
        properties: {
          x: { type: "number", minimum: 0, maximum: 1000 },
          y: { type: "number", minimum: 0, maximum: 1000 },
          width: { type: "number", minimum: 1, maximum: 1000 },
          height: { type: "number", minimum: 1, maximum: 1000 },
          text: { type: "string", minLength: 1, maxLength: 3000 },
          fontSize: { type: "number", minimum: 1, maximum: 200 },
          color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
          background: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
          bold: { type: "boolean" },
          align: { type: "string", enum: ["left", "center", "right"] },
        },
      },
    },
  },
};

export function parseSlideTranslation(value) {
  const result = JSON.parse(value);
  if (
    !Array.isArray(result?.blocks) ||
    !result.blocks.length ||
    result.blocks.length > 120
  )
    throw new Error("スライドの翻訳結果を読み取れませんでした。");
  let characters = 0;
  for (const block of result.blocks) {
    for (const key of ["x", "y", "width", "height", "fontSize"])
      if (!Number.isFinite(block[key])) throw new Error("文字位置が不正です。");
    if (
      block.x < 0 ||
      block.y < 0 ||
      block.width < 1 ||
      block.height < 1 ||
      block.x + block.width > 1000 ||
      block.y + block.height > 1000 ||
      block.fontSize < 1 ||
      block.fontSize > 200
    )
      throw new Error("文字位置が画像の範囲を超えています。");
    if (
      typeof block.text !== "string" ||
      !block.text.trim() ||
      block.text.length > 3000 ||
      !/^#[\da-f]{6}$/i.test(block.color) ||
      !/^#[\da-f]{6}$/i.test(block.background) ||
      typeof block.bold !== "boolean" ||
      !["left", "center", "right"].includes(block.align)
    )
      throw new Error("スライドの翻訳形式が不正です。");
    characters += block.text.length;
    if (characters > 12000)
      throw new Error("1枚のスライドとして翻訳量が多すぎます。");
  }
  return { blocks: result.blocks };
}
