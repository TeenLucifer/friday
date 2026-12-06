import theme from '@/modules/sidebar/assets/seti/vs-seti-icon-theme.json';
import languages from '@/modules/sidebar/assets/seti/language-associations.json';

/** Used by SidebarProjectTree for VS Code's bundled Seti icons and filename associations. */
export default function SidebarFileIcon({ name }: { name: string }) {
  const definitions: Record<string, { fontCharacter: string; fontColor?: string }> = theme.iconDefinitions;
  const filenames: Record<string, string> = theme.fileNames;
  const extensions: Record<string, string> = theme.fileExtensions;
  const languageIcons: Record<string, string> = theme.languageIds;
  const languageExtensions: Record<string, string> = languages.extensions;
  const languageFilenames: Record<string, string> = languages.filenames;
  const filename = name.toLowerCase();
  const suffixes = filename.split('.').slice(1).map((_part, index, parts) => parts.slice(index).join('.'));
  const extensionIcon = suffixes.map((suffix) => extensions[suffix]).find(Boolean);
  const language = languageFilenames[filename] || suffixes.map((suffix) => languageExtensions[suffix]).find(Boolean);
  const id = filenames[filename] || extensionIcon || (language && languageIcons[language]) || theme.file;
  const definition = definitions[id] || definitions[theme.file];
  // VS Code's theme stores CSS escapes ("\E04C"), not literal Unicode glyphs.
  const glyph = String.fromCodePoint(Number.parseInt(definition.fontCharacter.slice(1), 16));
  return <span aria-hidden="true" data-file-icon={id} className="seti-file-icon" style={{ color: definition.fontColor }}>{glyph}</span>;
}
