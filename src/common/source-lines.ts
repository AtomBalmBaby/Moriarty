/** Normalize source line separators without inventing a line for an empty file. */
export const sourceLines = (text: string): string[] => 
{
  if (text === "") return []
  const unix = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  return unix.replace(/\n$/, "").split("\n")
}

export const sourceLineCount = (text: string): number => sourceLines(text).length

export const sourceEol = (text: string): "\n" | "\r\n" | "\r" =>
  text.includes("\r\n") ? "\r\n" : text.includes("\r") ? "\r" : "\n"
