// "Send to PC.exe": one file that carries the whole program (and Node.js) inside it.
// It unpacks to %USERPROFILE%\.send-to-pc, starts app.mjs without a console window,
// and shuts everything down together. Build: node launcher/build.mjs
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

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

    static readonly string DataFolder = Environment.GetEnvironmentVariable("SENDTOPC_DATA")
        ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".send-to-pc");

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        if (args.Length > 0 && args[0] == "--pick-folder") return PickFolder(args.Length > 1 ? args[1] : "");

        bool first;
        using (Mutex mutex = new Mutex(true, "Local\\SendToPC-" + DataFolder.ToLowerInvariant().Replace('\\', '/'), out first))
        {
            if (!first)
            {
                ShowOpenWindow();
                return 0;
            }
            try { return Run(); }
            catch (Exception error) { return Fail("Send to PC could not start.\n\n" + error.Message); }
        }
    }

    static IntPtr FindAppWindow()
    {
        IntPtr found = IntPtr.Zero;
        uint owner;
        try { owner = uint.Parse(File.ReadAllText(Path.Combine(DataFolder, "window.pid"))); }
        catch (Exception) { return found; } // still starting: its window is about to appear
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

    static void ShowOpenWindow()
    {
        IntPtr window = FindAppWindow();
        if (window == IntPtr.Zero) return;
        if (IsIconic(window)) ShowWindow(window, 9);
        SetForegroundWindow(window);
    }

    // Edge names the window as its own while it starts, so keep checking during the first minute.
    static void NameWindow()
    {
        for (int i = 0; i < 240; i++)
        {
            try
            {
                IntPtr window = FindAppWindow();
                if (window != IntPtr.Zero) Identity.GiveToWindow(window, Application.ExecutablePath);
            }
            catch (Exception) { } // only the taskbar icon depends on this
            Thread.Sleep(250);
        }
    }

    static int Run()
    {
        string folder = Unpack();
        string node = FindNode(folder);

        ProcessStartInfo start = new ProcessStartInfo(node, "app.mjs");
        start.WorkingDirectory = folder;
        start.UseShellExecute = false;
        start.EnvironmentVariables["SENDTOPC_DATA"] = DataFolder;
        start.EnvironmentVariables["SENDTOPC_EXE"] = Application.ExecutablePath;
        start.CreateNoWindow = true;
        start.RedirectStandardError = true;
        start.StandardErrorEncoding = Encoding.UTF8;

        // Everything in this job ends when the launcher ends, so the phone server can never be left running.
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Limits limits = new Limits();
        limits.Flags = 0x2000; // kill on close
        int size = Marshal.SizeOf(typeof(Limits));
        IntPtr memory = Marshal.AllocHGlobal(size);
        Marshal.StructureToPtr(limits, memory, false);
        SetInformationJobObject(job, 9, memory, size);
        Marshal.FreeHGlobal(memory);

        File.Delete(Path.Combine(DataFolder, "window.pid")); // from the last time
        using (Process process = Process.Start(start))
        {
            AssignProcessToJobObject(job, process.Handle);
            Thread naming = new Thread(NameWindow);
            naming.IsBackground = true;
            naming.SetApartmentState(ApartmentState.STA);
            naming.Start();
            string error = process.StandardError.ReadToEnd();
            process.WaitForExit();
            if (process.ExitCode != 0) return Fail(error.Trim().Length > 0 ? error.Trim() : "Send to PC stopped unexpectedly. Open it again.");
        }
        return 0;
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
