using System;
using System.ComponentModel.Design;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.VisualStudio.ComponentModelHost;
using Microsoft.VisualStudio.LanguageServices;
using Microsoft.VisualStudio.Shell;
using Microsoft.Web.WebView2.Wpf;
using Newtonsoft.Json.Linq;
using Task = System.Threading.Tasks.Task;

namespace FlowLens;

[PackageRegistration(UseManagedResourcesOnly = true, AllowsBackgroundLoading = true)]
[Guid("9dbfe439-940c-4b28-aa96-b1092254ad9f")]
[ProvideMenuResource("Menus.ctmenu", 1)]
[ProvideToolWindow(typeof(FlowWindow), Style = VsDockStyle.Tabbed, Window = "DocumentWell")]
public sealed class FlowLensPackage : AsyncPackage
{
    static readonly Guid CmdSet = new("75ea037a-2cfb-49a7-af6c-f5dfa3d62fd6");

    protected override async Task InitializeAsync(CancellationToken ct, IProgress<ServiceProgressData> progress)
    {
        await JoinableTaskFactory.SwitchToMainThreadAsync(ct);
        Host.Dte = (EnvDTE80.DTE2)(await GetServiceAsync(typeof(EnvDTE.DTE)))!;
        Host.Ws = ((IComponentModel)(await GetServiceAsync(typeof(SComponentModel)))!).GetService<VisualStudioWorkspace>();
        Host.Start();

        var commands = (OleMenuCommandService)(await GetServiceAsync(typeof(IMenuCommandService)))!;
        commands.AddCommand(new MenuCommand((_, _) => _ = ShowAsync(Host.RootAtCaretAsync), new CommandID(CmdSet, 0x0100)));
        commands.AddCommand(new MenuCommand((_, _) => _ = ShowAsync(() => Task.FromResult(Host.LoadFlow())), new CommandID(CmdSet, 0x0101)));
    }

    async Task ShowAsync(Func<System.Threading.Tasks.Task<JObject?>> message)
    {
        var msg = await message();
        if (msg == null) return;
        await ShowToolWindowAsync(typeof(FlowWindow), 0, true, DisposalToken);
        Host.Show(msg);
    }
}

[Guid("01bd3040-113e-43f2-8ee1-ec50567c47b5")]
public sealed class FlowWindow : ToolWindowPane
{
    public FlowWindow() : base(null)
    {
        Caption = "FlowLens";
        var web = new WebView2();
        Content = web;
        _ = Host.AttachAsync(web, Path.Combine(Path.GetDirectoryName(typeof(FlowWindow).Assembly.Location)!, "web"));
    }
}
