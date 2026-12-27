export type Tool = { lang: string; name: string; glob: string; ready: string[]; install: string };

export const tools = (cursor: boolean): Tool[] => [
  {
    lang: 'csharp',
    name: 'Microsoft C#',
    glob: '**/*.csproj',
    ready: ['ms-dotnettools.csharp'],
    install: 'ms-dotnettools.csharp',
  },
  { lang: 'go', name: 'Go', glob: '**/go.mod', ready: ['golang.go'], install: 'golang.go' },
  {
    lang: 'python',
    name: 'Python',
    glob: '**/{pyproject.toml,requirements.txt}',
    ready: ['ms-python.python', 'anysphere.python', 'anysphere.cursorpyright'],
    install: cursor ? 'anysphere.python' : 'ms-python.python',
  },
  { lang: 'java', name: 'Java', glob: '**/{pom.xml,build.gradle,build.gradle.kts}', ready: ['redhat.java', 'vscjava.vscode-java-pack'], install: 'redhat.java' },
  { lang: 'kotlin', name: 'Kotlin', glob: '**/*.kt', ready: ['fwcd.kotlin', 'jetbrains.kotlin'], install: 'fwcd.kotlin' },
  { lang: 'rust', name: 'Rust', glob: '**/Cargo.toml', ready: ['rust-lang.rust-analyzer'], install: 'rust-lang.rust-analyzer' },
];

export const missingTools = (catalog: Tool[], present: string[], installed: (id: string) => boolean) =>
  catalog.filter((t) => present.includes(t.lang) && !t.ready.some(installed));

/** Cursor's store has no Microsoft C#. This is the official package file for this computer. */
export const csharpVsixUrl = (platform: string, arch: string) => {
  const target =
    platform === 'darwin' ? (arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64')
    : platform === 'win32' ? (arch === 'arm64' ? 'win32-arm64' : 'win32-x64')
    : arch === 'arm64' ? 'linux-arm64'
    : 'linux-x64';
  return `https://marketplace.visualstudio.com/_apis/public/gallery/publishers/ms-dotnettools/vsextensions/csharp/11.17.17/vspackage?targetPlatform=${target}`;
};
