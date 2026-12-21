using System.Diagnostics;
using System.Runtime.CompilerServices;

namespace DotnetBank;

public static class Tracing
{
    public static readonly ActivitySource Source = new("DotnetBank");

    // code.* attributes let FlowLens map each span to the exact method that created it.
    public static Activity? Trace([CallerMemberName] string name = "", [CallerFilePath] string file = "", [CallerLineNumber] int line = 0) =>
        Source.StartActivity(name)?
            .SetTag("code.function", name)
            .SetTag("code.filepath", file)
            .SetTag("code.lineno", line);
}
