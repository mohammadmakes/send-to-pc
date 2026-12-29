// "Send to PC.exe": one file that carries the whole program (and Node.js) inside it.
// It unpacks to %USERPROFILE%\.send-to-pc, starts app.mjs without a console window,
// keeps the icon by the clock, and shuts everything down together. Build: node launcher/build.mjs
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Drawing;

static class Launcher
{
    delegate bool WindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int size);

    [StructLayout(LayoutKind.Sequential)]
    struct Limits
    {
        public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinSet, MaxSet; public uint ActiveProcesses;
        public UIntPtr Affinity; public uint Priority, Scheduling;
        public ulong Io1, Io2, Io3, Io4, Io5, Io6;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }

    static readonly string DataFolder = Identity.DataFolder;

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        if (args.Length > 0 && args[0] == "--pick-folder") return PickFolder(args.Length > 1 ? args[1] : "");

        bool first;
        using (Mutex mutex = new Mutex(true, Identity.SignalName(""), out first))
        {
            if (!first)
            {
                AllowSetForegroundWindow(-1); // so the running copy may bring its window to the front
                Identity.Signal("open");
                return 0;
            }
            try { return Run(Array.IndexOf(args, "--tray") >= 0); }
            catch (Exception error) { return Fail("Send to PC could not start.\n\n" + error.Message); }
        }
    }

    // ---------- the program ----------
    static Process program;
    static Control ui; // runs things on the thread that owns the icon
    static NotifyIcon icon;
    static ToolStripMenuItem updateItem;
    static uint windowOwner;
    static bool quitting;

    static int Run(bool hidden)
    {
        string folder = Unpack();
        ProcessStartInfo start = new ProcessStartInfo(FindNode(folder), "app.mjs");
        start.WorkingDirectory = folder;
        start.UseShellExecute = false;
        start.EnvironmentVariables["SENDTOPC_DATA"] = DataFolder;
        start.EnvironmentVariables["SENDTOPC_EXE"] = Application.ExecutablePath;
        start.EnvironmentVariables["SENDTOPC_LAUNCHER"] = "1";
        start.EnvironmentVariables["SENDTOPC_HIDDEN"] = hidden ? "1" : "0";
        start.CreateNoWindow = true;
        start.RedirectStandardInput = start.RedirectStandardOutput = start.RedirectStandardError = true;
        start.StandardOutputEncoding = start.StandardErrorEncoding = Encoding.UTF8;

        // Everything in this job ends when the launcher ends, so the phone server can never be left running.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Limits limits = new Limits();
        limits.Flags = 0x2000; // kill on close
        int size = Marshal.SizeOf(typeof(Limits));
        IntPtr memory = Marshal.AllocHGlobal(size);
        Marshal.StructureToPtr(limits, memory, false);
        SetInformationJobObject(job, 9, memory, size);
        Marshal.FreeHGlobal(memory);

        ui = new Control();
        IntPtr handle = ui.Handle; // created here, on this thread
        StringBuilder errors = new StringBuilder();
        using (icon = CreateIcon())
        using (program = Process.Start(start))
        {
            AssignProcessToJobObject(job, program.Handle);
            program.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null) lock (errors) errors.AppendLine(e.Data); };
            program.BeginErrorReadLine();
            Thread reader = new Thread(delegate()
            {
                string line;
                while ((line = program.StandardOutput.ReadLine()) != null) { string text = line; OnUi(delegate { Handle(text); }); }
                program.WaitForExit();
                OnUi(Application.ExitThread);
            });
            reader.IsBackground = true;
            reader.Start();
            WaitFor("open", Open);
            WaitFor("quit", delegate { quitting = true; Send("quit now"); });
            Application.Run();
            icon.Visible = false;
            if (program.ExitCode == 0 || quitting) return 0;
            string error; lock (errors) error = errors.ToString().Trim();
            return Fail(error.Length > 0 ? error : "Send to PC stopped unexpectedly. Open it again.");
        }
    }

    static void OnUi(Action action) { try { ui.BeginInvoke(action); } catch (InvalidOperationException) { } }

    static void Send(string command)
    {
        try { program.StandardInput.WriteLine(command); program.StandardInput.Flush(); }
        catch (IOException) { } // it is just ending
    }

    // Another start of the exe asks this one to open its window; setup asks it to quit.
    static void WaitFor(string signal, Action action)
    {
        EventWaitHandle handle = new EventWaitHandle(false, EventResetMode.AutoReset, Identity.SignalName(signal));
        Thread thread = new Thread(delegate() { while (true) { handle.WaitOne(); OnUi(action); } });
        thread.IsBackground = true;
        thread.Start();
    }

    // What app.mjs reports.
    static void Handle(string line)
    {
        if (line.StartsWith("window "))
        {
            windowOwner = uint.Parse(line.Substring(7));
            Thread naming = new Thread(NameWindow);
            naming.IsBackground = true;
            naming.SetApartmentState(ApartmentState.STA);
            naming.Start(windowOwner);
        }
        else if (line == "hint") Balloon("Send to PC is still running", "Phones can still connect. To stop, right-click this icon and choose Quit.");
        else if (line.StartsWith("update "))
        {
            updateItem.Text = "Update to version " + line.Substring(7);
            updateItem.Visible = true;
            if (FindAppWindow(windowOwner) == IntPtr.Zero) Balloon("Version " + line.Substring(7) + " is ready", "Click here to open Send to PC and update it.");
        }
        else if (line == "busy")
        {
            if (MessageBox.Show("Files are still arriving from a phone. Quit anyway?", "Send to PC", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes) Send("quit now");
        }
        else if (line.StartsWith("install ")) Install(line.Substring(8));
    }

    // The setup runs outside the job, because it closes this app and opens the new one.
    static void Install(string setup)
    {
        try
        {
            ProcessStartInfo start = new ProcessStartInfo(setup, "/S /RELAUNCH");
            start.UseShellExecute = false;
            start.WorkingDirectory = DataFolder;
            using (Process.Start(start)) { }
        }
        catch (Exception) { Send("install failed"); }
    }

    // ---------- the icon by the clock ----------
    static NotifyIcon CreateIcon()
    {
        ContextMenuStrip menu = new ContextMenuStrip();
        ToolStripMenuItem open = new ToolStripMenuItem("Open Send to PC", null, delegate { Open(); });
        open.Font = new Font(open.Font, FontStyle.Bold);
        updateItem = new ToolStripMenuItem("Update", null, delegate { Send("update"); });
        updateItem.Visible = false;
        menu.Items.Add(open);
        menu.Items.Add("Open received files", null, delegate { Send("folder"); });
        menu.Items.Add(updateItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Quit", null, delegate { Send("quit"); });
        NotifyIcon created = new NotifyIcon();
        created.Icon = new Icon(Icon.ExtractAssociatedIcon(Application.ExecutablePath), SystemInformation.SmallIconSize);
        created.Text = "Send to PC: phones can connect";
        created.ContextMenuStrip = menu;
        created.MouseClick += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) Open(); };
        created.BalloonTipClicked += delegate { Open(); };
        created.Visible = true;
        return created;
    }

    static void Balloon(string title, string text) { icon.ShowBalloonTip(8000, title, text, ToolTipIcon.None); }

    // ---------- the window ----------
    static void Open()
    {
        IntPtr window = FindAppWindow(windowOwner);
        if (window == IntPtr.Zero) { Send("open"); return; }
        if (IsIconic(window)) ShowWindow(window, 9);
        SetForegroundWindow(window);
    }

    static IntPtr FindAppWindow(uint owner)
    {
        IntPtr found = IntPtr.Zero;
        if (owner == 0) return found;
        EnumWindows(delegate(IntPtr window, IntPtr data)
        {
            uint process;
            StringBuilder title = new StringBuilder(64);
            GetWindowThreadProcessId(window, out process);
            GetWindowText(window, title, 64);
            if (process != owner || !IsWindowVisible(window) || title.ToString() != "Send to PC") return true;
            found = window;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    // Edge names the window as its own while it starts, so keep checking during the first minute.
    static void NameWindow(object owner)
    {
        bool shown = false;
        for (int i = 0; i < 240 && windowOwner == (uint)owner; i++)
        {
            try
            {
                IntPtr window = FindAppWindow((uint)owner);
                if (window != IntPtr.Zero)
                {
                    Identity.GiveToWindow(window, Application.ExecutablePath);
                    if (!shown) { shown = true; SetForegroundWindow(window); }
                }
            }
            catch (Exception) { } // only the taskbar icon depends on this
            Thread.Sleep(250);
        }
    }

    static int Fail(string message)
    {
        MessageBox.Show(message, "Send to PC", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return 1;
    }

    static Stream Resource(string name) { return Assembly.GetExecutingAssembly().GetManifestResourceStream(name); }

    // Each build unpacks into its own folder. Files get their final name only once complete.
    static string Unpack()
    {
        string build;
        using (StreamReader reader = new StreamReader(Resource("build"))) build = reader.ReadToEnd().Trim();
        string programs = Path.Combine(DataFolder, "program");
        string folder = Path.Combine(programs, build);
        Directory.CreateDirectory(folder);
        foreach (string name in Assembly.GetExecutingAssembly().GetManifestResourceNames())
        {
            if (!name.StartsWith("file:")) continue;
            using (Stream source = Resource(name)) Save(source, Path.Combine(folder, name.Substring(5)));
        }
        foreach (string old in Directory.GetDirectories(programs))
        {
            if (string.Equals(Path.GetFileName(old), build, StringComparison.OrdinalIgnoreCase)) continue;
            try { Directory.Delete(old, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
        return folder;
    }

    static void Save(Stream source, string path)
    {
        using (FileStream target = File.Create(path + ".new")) source.CopyTo(target);
        if (File.Exists(path)) File.Delete(path);
        File.Move(path + ".new", path);
    }

    // Use the PC's own Node.js when it is recent enough, else the copy inside this exe.
    static string FindNode(string folder)
    {
        string installed = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs\\node.exe");
        if (Environment.GetEnvironmentVariable("SENDTOPC_OWN_NODE") != "1" && File.Exists(installed)
            && FileVersionInfo.GetVersionInfo(installed).FileMajorPart >= 22) return installed;
        string own = Path.Combine(folder, "node.exe");
        if (!File.Exists(own))
            using (GZipStream source = new GZipStream(Resource("node"), CompressionMode.Decompress)) Save(source, own);
        return own;
    }

    static int PickFolder(string current)
    {
        using (Form owner = new Form())
        using (FolderBrowserDialog dialog = new FolderBrowserDialog())
        {
            owner.ShowInTaskbar = false; owner.TopMost = true; owner.Opacity = 0;
            owner.StartPosition = FormStartPosition.CenterScreen; owner.Size = new System.Drawing.Size(1, 1);
            owner.Show(); owner.Activate();
            dialog.Description = "Choose where files from your phone are saved";
            if (Directory.Exists(current)) dialog.SelectedPath = current;
            if (dialog.ShowDialog(owner) != DialogResult.OK) return 0;
            byte[] path = Encoding.UTF8.GetBytes(dialog.SelectedPath);
            using (Stream output = Console.OpenStandardOutput()) output.Write(path, 0, path.Length);
        }
        return 0;
    }
}
