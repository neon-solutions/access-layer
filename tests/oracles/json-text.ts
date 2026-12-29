/** How the usual JSON libraries write a string. They all mean the same text. */
export const JSON_WRITERS = ["JavaScript", "Python", "PHP", "Swift", "Go", ".NET"] as const;
export type JsonWriter = (typeof JSON_WRITERS)[number];

const isAscii = (character: string) => character <= "~";

/** The characters that a library writes as numbers. */
const asNumbers: Record<JsonWriter, (character: string) => boolean> = {
  JavaScript: () => false,
  // `json.dumps(value)`
  Python: (character) => !isAscii(character),
  // `json_encode($value)`
  PHP: (character) => !isAscii(character),
  // `JSONEncoder().encode(value)`
  Swift: () => false,
  // `json.Marshal(value)`
  Go: (character) => "<>&\u2028\u2029".includes(character),
  // `JsonSerializer.Serialize(value)`
  ".NET": (character) => !isAscii(character) || "\"'&<>+`".includes(character),
};

/** The value inside of a JSON string, without the quotes. */
export const inJsonWith = (writer: JsonWriter, value: string) =>
  Array.from(value)
    .map((character) => {
      if (asNumbers[writer](character)) {
        return character
          .split("")
          .map((unit) => {
            const number = unit.charCodeAt(0).toString(16).padStart(4, "0");
            return `\\u${writer === ".NET" ? number.toUpperCase() : number}`;
          })
          .join("");
      }
      if (character === "/" && (writer === "PHP" || writer === "Swift")) return "\\/";
      return JSON.stringify(character).slice(1, -1);
    })
    .join("");
