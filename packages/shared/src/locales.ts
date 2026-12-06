/** The one list of UI languages. Adding a language starts here; see docs/guides/adding-a-language.md.
 *  Keep this file free of syntax that Node cannot strip (enums, namespaces): scripts/i18n-check.mjs
 *  imports it directly. */
export const LOCALES = ["de", "en"] as const;

export type Locale = (typeof LOCALES)[number];

/** Source of truth for translations and the runtime fallback. */
export const SOURCE_LOCALE: Locale = "de";

export function isLocale(value: unknown): value is Locale {
  return (LOCALES as readonly unknown[]).includes(value);
}

/** Field on a catalog entry that holds the exercise name for a locale, e.g. "de" -> "nameDe". */
export type NameField<L extends string = Locale> = `name${Capitalize<L>}`;

export function nameField<L extends string>(locale: L): NameField<L> {
  return `name${locale.charAt(0).toUpperCase()}${locale.slice(1)}` as NameField<L>;
}
