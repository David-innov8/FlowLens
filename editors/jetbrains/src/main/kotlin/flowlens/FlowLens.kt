package flowlens

import com.google.gson.Gson
import com.google.gson.JsonParser
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.runReadAction
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.fileChooser.FileChooserFactory
import com.intellij.openapi.fileChooser.FileSaverDescriptor
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.DumbService
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.guessProjectDir
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.TextRange
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.wm.StatusBar
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiNamedElement
import com.intellij.psi.search.searches.DefinitionsScopedSearch
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import com.intellij.xdebugger.XDebugProcess
import com.intellij.xdebugger.XDebugSession
import com.intellij.xdebugger.XDebugSessionListener
import com.intellij.xdebugger.XDebuggerManager
import com.intellij.xdebugger.XDebuggerManagerListener
import com.intellij.xdebugger.XDebuggerUtil
import com.intellij.xdebugger.breakpoints.XBreakpoint
import com.intellij.xdebugger.breakpoints.XBreakpointListener
import com.intellij.xdebugger.breakpoints.XLineBreakpoint
import com.intellij.xdebugger.frame.XExecutionStack
import com.intellij.xdebugger.frame.XStackFrame
import com.intellij.xdebugger.frame.XSuspendContext
import java.awt.datatransfer.StringSelection
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import javax.swing.JComponent

// Same shapes as src/types.ts.
data class Range(val start: Int, val end: Int)
data class MethodNode(
    val id: String, val name: String, val detail: String, val uri: String, val range: Range, val code: String,
    val external: Boolean, val isInterface: Boolean, val spanOnly: Boolean? = null, val timing: String? = null,
)
data class CallEdge(
    val from: String, val to: String, val callSiteLines: MutableList<Int>,
    var viaInterface: Boolean? = null, val viaMessage: Boolean? = null,
)
data class SavedFlow(val root: String, val nodes: List<MethodNode>, val edges: List<CallEdge>, val expanded: List<String>, val pinned: List<String>)

// No common "function" type across language plugins, so match PSI class names:
// PsiMethod, KtNamedFunction, GoFunctionDeclaration, GoMethodSpec, PyFunction, JSFunction, RsFunction, …
private val functionName = Regex("Method|Function|Constructor")
private val notFunction = Regex("Call|Reference|Lit|Expression|Lambda|Parameter|FunctionType|MethodType")
fun isFunction(e: PsiElement) =
    e is PsiNamedElement && e !is PsiFile && e.javaClass.simpleName.let { functionName.containsMatchIn(it) && !notFunction.containsMatchIn(it) }
fun functionAt(e: PsiElement?): PsiElement? = PsiTreeUtil.findFirstParent(e, false) { isFunction(it) }

@Service(Service.Level.PROJECT)
class Host(private val project: Project) : Disposable {
    private val gson = Gson()
    private var browser: JBCefBrowser? = null
    private var loaded = false
    private var initial: Any? = null
    private var session: XDebugSession? = null
    private val interfaces = mutableSetOf<String>()

    init {
        val bus = project.messageBus.connect(this)
        bus.subscribe(XBreakpointListener.TOPIC, object : XBreakpointListener<XBreakpoint<*>> {
            override fun breakpointAdded(b: XBreakpoint<*>) = sendBreakpoints()
            override fun breakpointRemoved(b: XBreakpoint<*>) = sendBreakpoints()
            override fun breakpointChanged(b: XBreakpoint<*>) = sendBreakpoints()
        })
        bus.subscribe(XDebuggerManager.TOPIC, object : XDebuggerManagerListener {
            override fun processStarted(process: XDebugProcess) {
                val s = process.session
                s.addSessionListener(object : XDebugSessionListener {
                    override fun sessionPaused() = showStack(s)
                    override fun stackFrameChanged() = showStack(s)
                    override fun sessionResumed() = clear()
                    override fun sessionStopped() = clear()
                })
            }
        })
    }

    override fun dispose() {}

    private fun post(msg: Any) {
        val b = browser ?: return
        b.cefBrowser.executeJavaScript("window.postMessage(${gson.toJson(msg)}, 'http://flowlens.local')", b.cefBrowser.url, 0)
    }
    private fun clear() = post(mapOf("type" to "debug:clear"))
    private fun status(text: String) = ui { StatusBar.Info.set("FlowLens: $text", project) }
    private fun ui(block: () -> Unit) = ApplicationManager.getApplication().invokeLater(block)
    private fun smartRead(block: () -> Unit) =
        ApplicationManager.getApplication().executeOnPooledThread { DumbService.getInstance(project).runReadActionInSmartMode(block) }
    private fun fileOf(uri: String) = VirtualFileManager.getInstance().findFileByUrl(uri)?.takeIf { ProjectFileIndex.getInstance(project).isInContent(it) }

    fun component(): JComponent {
        val b = JBCefBrowser()
        Disposer.register(this, b)
        browser = b
        val query = JBCefJSQuery.create(b as JBCefBrowserBase)
        query.addHandler { json -> handle(json); null }
        val res = { name: String -> javaClass.getResource("/web/$name")!!.readText() }
        val nonce = UUID.randomUUID().toString().replace("-", "")
        val origin = "http://flowlens.local"
        b.loadHTML(
            res("host.html")
                .replace("script-src 'self';", "script-src 'nonce-$nonce';")
                .replace("<!--HOST_BRIDGE-->", "<script nonce=\"$nonce\">window.flowlensSend = function (m) { ${query.inject("m")} };</script>")
                .replace("<link rel=\"stylesheet\" href=\"webview.css\" />", "<style>${res("webview.css")}</style>")
                .replace("<script src=\"webview.js\"></script>", "<script nonce=\"$nonce\">${res("webview.js")}</script>"),
            origin, // real origin, so post() targets flowlens.local instead of about:blank
        )
        return b.component
    }

    fun show(msg: Any) = ui {
        ToolWindowManager.getInstance(project).getToolWindow("FlowLens")?.show()
        initial = msg
        if (loaded) post(msg)
    }

    fun showRoot(file: PsiFile, offset: Int) = smartRead {
        // Cursor on a call → the called function; otherwise the function around the cursor.
        val called = file.findReferenceAt(offset)?.resolve()?.takeIf { isFunction(it) && inProject(it) }
        val fn = called ?: functionAt(file.findElementAt(offset))
        if (fn == null) status("no function found at the cursor.")
        else {
            interfaces.clear()
            show(mapOf("type" to "graph:init", "node" to node(fn)))
        }
    }

    private fun handle(json: String) {
        val m = JsonParser.parseString(json).asJsonObject
        when (m["type"].asString) {
            "ready" -> {
                loaded = true
                initial?.let(::post)
                sendBreakpoints()
                session?.let(::showStack)
            }
            "node:expand" -> smartRead {
                val (nodes, edges) = expand(m["id"].asString)
                post(mapOf("type" to "graph:add", "nodes" to nodes, "edges" to edges))
            }
            "node:open" -> ui {
                val id = m["id"].asString
                val line = id.substringAfterLast('#', "").toIntOrNull() ?: return@ui
                fileOf(id.substringBeforeLast('#'))?.let { OpenFileDescriptor(project, it, line, 0).navigate(true) }
            }
            "breakpoint:toggle" -> ui {
                fileOf(m["uri"].asString)?.let { XDebuggerUtil.getInstance().toggleLineBreakpoint(project, it, m["line"].asInt) }
            }
            "flow:save" -> ui { saveFlow(gson.fromJson(m["flow"], SavedFlow::class.java)) }
            "flow:mermaid" -> {
                CopyPasteManager.getInstance().setContents(StringSelection("```mermaid\n" + mermaid(gson.fromJson(m["flow"], SavedFlow::class.java)) + "\n```\n"))
                status("Mermaid diagram copied — paste it into a PR, issue or Markdown doc.")
            }
            "flow:png" -> ui {
                val dataUrl = m["dataUrl"].asString
                if (!dataUrl.startsWith("data:image/png;base64,")) return@ui
                val target = FileChooserFactory.getInstance().createSaveFileDialog(FileSaverDescriptor("Export PNG", "", "png"), project)
                    .save(project.guessProjectDir(), "flow.png")
                target?.file?.writeBytes(Base64.getDecoder().decode(dataUrl.removePrefix("data:image/png;base64,")))
            }
            "flow:ai" -> askAi(gson.fromJson(m["flow"], SavedFlow::class.java), m["mode"].asString)
        }
    }

    private fun inProject(e: PsiElement) = e.containingFile?.virtualFile?.let { ProjectFileIndex.getInstance(project).isInContent(it) } == true

    private fun node(target: PsiElement): MethodNode {
        val fn = target.navigationElement
        val file = fn.containingFile
        val vf = file?.virtualFile
        val doc = file?.let { PsiDocumentManager.getInstance(project).getDocument(it) }
        val uri = vf?.url ?: ""
        val start = doc?.getLineNumber(fn.textRange.startOffset) ?: 0
        val end = doc?.getLineNumber(fn.textRange.endOffset) ?: 0
        val id = "$uri#$start"
        val owner = PsiTreeUtil.findFirstParent(fn, true) { it is PsiNamedElement && it !is PsiFile && it.name != null } as PsiNamedElement?
        return MethodNode(
            id = id,
            name = (fn as? PsiNamedElement)?.name ?: "?",
            detail = owner?.name ?: file?.name ?: "",
            uri = uri,
            range = Range(start, end),
            code = if (doc != null && inProject(fn)) doc.getText(TextRange(doc.getLineStartOffset(start), doc.getLineEndOffset(end))) else "",
            external = !inProject(fn),
            isInterface = id in interfaces,
        )
    }

    private fun methodAt(file: VirtualFile, line: Int): PsiElement? {
        val psi = PsiManager.getInstance(project).findFile(file) ?: return null
        val doc = PsiDocumentManager.getInstance(project).getDocument(psi) ?: return null
        if (line !in 0 until doc.lineCount) return null
        val text = doc.getText(TextRange(doc.getLineStartOffset(line), doc.getLineEndOffset(line)))
        return functionAt(psi.findElementAt(doc.getLineStartOffset(line) + text.length - text.trimStart().length))
    }

    private fun implementations(fn: PsiElement) =
        DefinitionsScopedSearch.search(fn).findAll().map { it.navigationElement }.filter { isFunction(it) && it != fn && inProject(it) }

    private fun expand(id: String): Pair<List<MethodNode>, Collection<CallEdge>> {
        val nodes = mutableListOf<MethodNode>()
        val edges = linkedMapOf<String, CallEdge>()
        val fn = fileOf(id.substringBeforeLast('#'))?.let { methodAt(it, id.substringAfterLast('#').toInt()) } ?: return nodes to edges.values
        val doc = PsiDocumentManager.getInstance(project).getDocument(fn.containingFile) ?: return nodes to edges.values

        fun add(target: PsiElement, line: Int, viaInterface: Boolean) {
            val n = node(target)
            nodes += n
            val e = edges.getOrPut(n.id) { CallEdge(id, n.id, mutableListOf()) }
            if (viaInterface) e.viaInterface = true
            if (line >= 0) e.callSiteLines += line
        }

        // Expanding an interface/abstract function shows all its implementations.
        if (id in interfaces) {
            implementations(fn).forEach { add(it, -1, true) }
            return nodes to edges.values
        }
        PsiTreeUtil.processElements(fn) { el ->
            for (ref in el.references) {
                val target = ref.resolve()?.navigationElement ?: continue
                if (!isFunction(target) || target == fn) continue
                val line = doc.getLineNumber(el.textRange.startOffset)
                val impls = if (inProject(target)) implementations(target) else emptyList()
                when {
                    impls.size == 1 -> add(impls[0], line, true)
                    impls.size > 1 -> {
                        interfaces += node(target).id
                        add(target, line, false)
                    }
                    else -> add(target, line, false)
                }
            }
            true
        }
        return nodes to edges.values
    }

    private fun sendBreakpoints() {
        if (!loaded) return
        val bps = runReadAction {
            XDebuggerManager.getInstance(project).breakpointManager.allBreakpoints
                .filterIsInstance<XLineBreakpoint<*>>()
                .map { mapOf("uri" to it.fileUrl, "line" to it.line) }
        }
        post(mapOf("type" to "breakpoints:update", "breakpoints" to bps))
    }

    /** Paused → stacks of every thread/goroutine that is inside project code (active one first). */
    private fun showStack(s: XDebugSession) {
        session = s
        if (!loaded) return
        val ctx = s.suspendContext ?: return clear()
        val active = ctx.activeExecutionStack
        stacksOf(ctx).thenCompose { all ->
            val ordered = (listOfNotNull(active) + all.filter { it.displayName != active?.displayName }).take(50)
            val frames = ordered.map(::framesOf)
            CompletableFuture.allOf(*frames.toTypedArray()).thenApply { ordered.zip(frames.map { it.join() }) }
        }.thenAccept { threads ->
            smartRead {
                val nodes = mutableListOf<MethodNode>()
                val edges = mutableListOf<CallEdge>()
                val stacks = threads.mapIndexedNotNull { i, (stack, stackFrames) ->
                    val frames = mutableListOf<Map<String, Any>>()
                    for (f in stackFrames) {
                        val pos = f.sourcePosition ?: continue
                        val node = methodAt(pos.file, pos.line)?.let(::node) ?: continue
                        val callee = frames.lastOrNull()?.get("id")
                        if (callee != null && callee != node.id) edges += CallEdge(node.id, callee as String, mutableListOf(pos.line))
                        nodes += node
                        frames += mapOf("id" to node.id, "line" to pos.line)
                    }
                    if (frames.isEmpty()) null else mapOf("id" to i, "name" to stack.displayName, "frames" to frames)
                }
                post(mapOf("type" to "graph:add", "nodes" to nodes, "edges" to edges))
                post(mapOf("type" to "debug:stack", "threads" to stacks))
            }
        }
    }

    private fun stacksOf(ctx: XSuspendContext): CompletableFuture<List<XExecutionStack>> {
        val all = mutableListOf<XExecutionStack>()
        val result = CompletableFuture<List<XExecutionStack>>()
        ctx.computeExecutionStacks(object : XSuspendContext.XExecutionStackContainer {
            override fun addExecutionStack(stacks: List<XExecutionStack>, last: Boolean) {
                all += stacks
                if (last) result.complete(all)
            }
            override fun errorOccurred(errorMessage: String) {
                result.complete(all)
            }
        })
        return result.completeOnTimeout(all, 5, TimeUnit.SECONDS)
    }

    private fun framesOf(stack: XExecutionStack): CompletableFuture<List<XStackFrame>> {
        val all = listOfNotNull(stack.topFrame).toMutableList()
        val result = CompletableFuture<List<XStackFrame>>()
        stack.computeStackFrames(all.size, object : XExecutionStack.XStackFrameContainer {
            override fun addStackFrames(stackFrames: List<XStackFrame>, last: Boolean) {
                all += stackFrames
                if (last) result.complete(all)
            }
            override fun errorOccurred(errorMessage: String) {
                result.complete(all)
            }
        })
        return result.completeOnTimeout(all, 5, TimeUnit.SECONDS)
    }

    /** Rewrites node uris and the ids built from them, like mapUris in src/share.ts. */
    private fun mapUris(flow: SavedFlow, f: (String) -> String): SavedFlow {
        val ids = flow.nodes.associate { it.id to if (it.uri.isNullOrEmpty()) it.id else "${f(it.uri)}#${it.range.start}" }
        val id = { x: String -> ids[x] ?: x }
        return SavedFlow(
            id(flow.root),
            flow.nodes.map { it.copy(id = id(it.id), uri = if (it.uri.isNullOrEmpty()) "" else f(it.uri)) },
            flow.edges.map { it.copy(from = id(it.from), to = id(it.to)) },
            flow.expanded.map(id),
            flow.pinned.map(id),
        )
    }

    private fun saveFlow(flow: SavedFlow) {
        val base = project.guessProjectDir()?.url ?: ""
        val name = flow.nodes.find { it.id == flow.root }?.name?.replace(Regex("\\W+"), "-") ?: "flow"
        val target = FileChooserFactory.getInstance().createSaveFileDialog(FileSaverDescriptor("Save FlowLens Flow", "", "json"), project)
            .save(project.guessProjectDir(), "$name.flowlens.json") ?: return
        target.file.writeText(gson.toJson(mapUris(flow) { it.removePrefix("$base/") }))
        status("saved ${target.file.name}")
    }

    fun openFlow() = ui {
        val base = project.guessProjectDir() ?: return@ui
        val file = FileChooser.chooseFile(FileChooserDescriptorFactory.createSingleFileDescriptor("json"), project, base) ?: return@ui
        val flow = gson.fromJson(String(file.contentsToByteArray()), SavedFlow::class.java)
        interfaces.clear()
        show(mapOf("type" to "graph:load", "flow" to mapUris(flow) { p ->
            if ("://" in p || p.startsWith("/") || "\\" in p || ".." in p || "%2e" in p.lowercase() || Regex("^[A-Za-z]:").containsMatchIn(p)) ""
            else fileOf("${base.url}/$p")?.url ?: ""
        }))
    }

    private fun mermaid(flow: SavedFlow): String {
        val key = flow.nodes.mapIndexed { i, n -> n.id to "n$i" }.toMap()
        val arrow = { e: CallEdge -> if (e.viaMessage == true) "-. message .->" else if (e.viaInterface == true) "-.->" else "-->" }
        return (listOf("flowchart TD") +
            flow.nodes.map { n -> "  ${key[n.id]}[\"${((if (n.isInterface) "◇ " else "") + n.name + (n.timing?.let { " ($it)" } ?: "")).replace("\"", "#quot;")}\"]" } +
            flow.edges.filter { it.from in key && it.to in key }.map { "  ${key[it.from]} ${arrow(it)} ${key[it.to]}" }).joinToString("\n")
    }

    /** JetBrains gives plugins no general AI API, so the prompt goes to the clipboard for AI Assistant or any AI chat. */
    private fun askAi(flow: SavedFlow, mode: String) {
        val base = project.guessProjectDir()?.url ?: ""
        val question = if (mode == "explain") "Explain this flow step by step: what happens from the first method to the last, and why. Point out anything risky or surprising." else ""
        val prompt = (listOf(
            "You are helping a developer understand how a request flows through their code.",
            "Call graph (Mermaid). Dotted \"message\" edges are MediatR-style dispatch; dashed edges go through an interface; times are from a recorded run.",
            "```mermaid\n${mermaid(flow)}\n```",
            "Code of each method:",
        ) + flow.nodes.filter { !it.code.isNullOrEmpty() }.map {
            "### ${it.name} (${it.uri.removePrefix("$base/")}:${it.range.start + 1})\n```\n${it.code.lines().take(80).joinToString("\n")}\n```"
        } + "Question: $question").joinToString("\n\n")
        ui {
            if (Messages.showYesNoDialog(project, "Copy the diagram and method code to your clipboard?", "FlowLens", null) == Messages.YES) {
                CopyPasteManager.getInstance().setContents(StringSelection(prompt))
                status("prompt (diagram + code) copied — paste it into AI Assistant or any AI chat" + if (mode == "ask") " and type your question at the end." else ".")
            }
        }
    }
}

class FlowWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        toolWindow.contentManager.addContent(ContentFactory.getInstance().createContent(project.service<Host>().component(), "", false))
    }
}

class ShowFlowAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val file = e.getData(CommonDataKeys.PSI_FILE) ?: return
        project.service<Host>().showRoot(file, editor.caretModel.offset)
    }
}

class OpenFlowAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        e.project?.service<Host>()?.openFlow()
    }
}
