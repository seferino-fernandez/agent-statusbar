/** A Markdown file imported `with { type: "text" }`: Bun inlines its contents as one string. */
declare module "*.md" {
  const text: string;
  export default text;
}
