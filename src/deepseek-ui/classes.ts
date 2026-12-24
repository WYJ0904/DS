export function clsx(...classes: (string | boolean | undefined)[]) {
  return classes.filter(value => typeof value === "string" && value).join(" ");
}
