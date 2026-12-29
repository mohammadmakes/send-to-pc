// SendToPC-setup.exe (built with SETUP defined) and the Uninstall.exe it installs.
// Installs for the current user only, so no admin permission is needed. /S runs without a window.
// /RELAUNCH is an update started by the app: it opens the app again and leaves the Desktop icon as it was.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Product
{
    public const string Name = "Send to PC";
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\SendToPC";
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    public static readonly string Folder = Path.Combine(Special(Environment.SpecialFolder.LocalApplicationData), "Programs", Name);
    public static readonly string Exe = Path.Combine(Folder, Name + ".exe");
    static readonly string Uninstaller = Path.Combine(Folder, "Uninstall.exe");
    static readonly string StartMenu = Path.Combine(Special(Environment.SpecialFolder.Programs), Name + ".lnk");
    static readonly string Desktop = Path.Combine(Special(Environment.SpecialFolder.DesktopDirectory), Name + ".lnk");
    static readonly string Data = Identity.DataFolder;

    static string Special(Environment.SpecialFolder folder) { return Environment.GetFolderPath(folder); }

    public static void CloseApp()
    {
        // Ask first, so its icon by the clock goes away too.
        if (Identity.Signal("quit"))
            for (int i = 0; i < 25 && Process.GetProcessesByName(Name).Length > 0; i++) Thread.Sleep(200);
        foreach (Process app in Process.GetProcessesByName(Name))
            using (app)
            {
                try { app.Kill(); app.WaitForExit(5000); }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
    }

    // The exe can stay locked for a moment after the app closes.
    static void Retry(Action action)
    {
        for (int i = 0; ; i++)
        {
            try { action(); return; }
            catch (Exception error)
            {
                if (i >= 20 || !(error is IOException || error is UnauthorizedAccessException)) throw;
                Thread.Sleep(250);
            }
        }
    }

#if SETUP
    public static void Install(bool desktopIcon, Action<int> progress)
    {
        CloseApp();
        Directory.CreateDirectory(Folder);
        Unpack("app", Exe, progress);
        Unpack("uninstaller", Uninstaller, null);
        Shortcut(StartMenu);
        if (desktopIcon) Shortcut(Desktop);
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallKey))
        {
            key.SetValue("DisplayName", Name);
            key.SetValue("DisplayVersion", Assembly.GetExecutingAssembly().GetName().Version.ToString(3));
            key.SetValue("DisplayIcon", Exe);
            key.SetValue("InstallLocation", Folder);
            key.SetValue("UninstallString", "\"" + Uninstaller + "\"");
            key.SetValue("QuietUninstallString", "\"" + Uninstaller + "\" /S");
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
            key.SetValue("EstimatedSize", (int)(new FileInfo(Exe).Length / 1024));
        }
    }

    static void Unpack(string resource, string path, Action<int> progress)
    {
        string fresh = path + ".new";
        using (Stream source = Assembly.GetExecutingAssembly().GetManifestResourceStream(resource))
        using (FileStream target = File.Create(fresh))
        {
            byte[] buffer = new byte[1 << 20];
            int read;
            while ((read = source.Read(buffer, 0, buffer.Length)) > 0)
            {
                target.Write(buffer, 0, read);
                if (progress != null) progress((int)(target.Length * 100 / source.Length));
            }
        }
        Retry(delegate { if (File.Exists(path)) File.Delete(path); File.Move(fresh, path); });
    }

    static void Shortcut(string path)
    {
        Type type = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(type);
        object link = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { path });
        Set(link, "TargetPath", Exe);
        Set(link, "WorkingDirectory", Folder);
        Set(link, "Description", "Receive files from your phone");
        link.GetType().InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
        Identity.GiveToShortcut(path);
    }

    static void Set(object target, string name, string value)
    {
        target.GetType().InvokeMember(name, BindingFlags.SetProperty, null, target, new object[] { value });
    }
#else
    // Removes only what setup and the app created. Files received from phones are never touched.
    public static void Remove()
    {
        CloseApp();
        Retry(delegate { File.Delete(Exe); });
        Retry(delegate { File.Delete(Uninstaller); });
        RemoveIfEmpty(Folder);
        File.Delete(StartMenu);
        File.Delete(Desktop);
        foreach (string name in new[] { "program", "window", "update" })
        {
            string folder = Path.Combine(Data, name);
            if (Directory.Exists(folder)) Retry(delegate { Directory.Delete(folder, true); });
        }
        foreach (string name in new[] { "config.json", "window.pid" })
            if (Directory.Exists(Data)) File.Delete(Path.Combine(Data, name));
        RemoveIfEmpty(Data);
        using (RegistryKey run = Registry.CurrentUser.OpenSubKey(RunKey, true))
            if (run != null) run.DeleteValue("SendToPC", false);
        Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false);
    }

    static void RemoveIfEmpty(string folder)
    {
        try { if (Directory.Exists(folder) && Directory.GetFileSystemEntries(folder).Length == 0) Directory.Delete(folder); }
        catch (IOException) { }
    }
#endif
}

sealed class Wizard : Form
{
    static readonly Color Back = Color.FromArgb(14, 18, 23), Card = Color.FromArgb(43, 54, 66), Ink = Color.FromArgb(242, 245, 248),
        Muted = Color.FromArgb(169, 187, 208), Accent = Color.FromArgb(229, 90, 64), OnAccent = Color.FromArgb(38, 11, 5);

    readonly float scale;
    readonly Label title = new Label(), text = new Label();
    readonly CheckBox option = new CheckBox();
    readonly Button main = new Button(), second = new Button();
    readonly Panel track = new Panel(), fill = new Panel();
    bool working, finished;

    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr window, int name, ref int value, int size);

    int S(int value) { return (int)Math.Round(value * scale); }

    public Wizard()
    {
        using (Graphics g = CreateGraphics()) scale = g.DpiX / 96f;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Back; ForeColor = Ink;
        Font = new Font("Segoe UI", 10.5f);
        FormBorderStyle = FormBorderStyle.FixedSingle; MaximizeBox = false; StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(S(500), S(300));

        PictureBox picture = new PictureBox();
        picture.Image = Image.FromStream(Assembly.GetExecutingAssembly().GetManifestResourceStream("picture"));
        picture.SizeMode = PictureBoxSizeMode.Zoom;
        picture.SetBounds(S(32), S(32), S(64), S(64));
        title.Font = new Font("Segoe UI Semibold", 17f);
        title.UseMnemonic = text.UseMnemonic = false;
        title.SetBounds(S(114), S(28), S(364), S(38));
        text.ForeColor = Muted;
        text.SetBounds(S(116), S(68), S(352), S(76));
        option.SetBounds(S(118), S(154), S(352), S(28));
        option.Checked = true;
        track.BackColor = Card; fill.BackColor = Accent;
        track.SetBounds(S(118), S(164), S(350), S(8));
        fill.SetBounds(0, 0, 0, S(8));
        track.Controls.Add(fill);
        track.Visible = false;
        Style(main, Accent, OnAccent, 328);
        Style(second, Back, Ink, 178);
        main.Click += delegate { Next(); };
        second.Click += delegate { Close(); };
        AcceptButton = main; CancelButton = second;
        Controls.AddRange(new Control[] { picture, title, text, option, track, main, second });
        FormClosing += delegate(object sender, FormClosingEventArgs e) { if (working) e.Cancel = true; };
#if SETUP
        bool update = File.Exists(Product.Exe);
        Text = Product.Name + " Setup";
        title.Text = (update ? "Update " : "Install ") + Product.Name;
        text.Text = "Receive photos, videos and files from your phone over WiFi. No admin permission is needed."
            + (update ? " Your login and settings stay the same." : "");
        option.Text = "Add an icon to the Desktop";
        main.Text = update ? "Update" : "Install";
#else
        Text = "Uninstall " + Product.Name;
        title.Text = "Uninstall " + Product.Name + "?";
        text.Text = "The app, its login and its settings will be removed. Files you received from phones stay where they are.";
        option.Visible = false;
        main.Text = "Uninstall";
#endif
        second.Text = "Cancel";
    }

    void Style(Button button, Color back, Color ink, int left)
    {
        button.FlatStyle = FlatStyle.Flat;
        button.FlatAppearance.BorderColor = back == Accent ? Accent : Card;
        button.BackColor = back; button.ForeColor = ink;
        button.Font = new Font("Segoe UI Semibold", 10.5f);
        button.SetBounds(S(left), S(236), S(140), S(40));
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int dark = 1;
        try { DwmSetWindowAttribute(Handle, 20, ref dark, 4); } catch (DllNotFoundException) { }
    }

    void Next()
    {
        if (finished) { Finish(); return; }
        working = true;
        main.Visible = second.Visible = option.Visible = false;
        bool chosen = option.Checked;
#if SETUP
        title.Text = "Installing " + Product.Name;
        track.Visible = true;
#else
        title.Text = "Uninstalling " + Product.Name;
#endif
        text.Text = "This takes a few seconds.";
        Thread thread = new Thread(delegate()
        {
            string problem = null;
            try
            {
#if SETUP
                Product.Install(chosen, delegate(int percent) { BeginInvoke((Action)delegate { fill.Width = track.Width * percent / 100; }); });
#else
                Product.Remove();
#endif
            }
            catch (Exception error) { problem = error.Message; }
            BeginInvoke((Action)delegate { Done(problem); });
        });
        thread.SetApartmentState(ApartmentState.STA); // the shortcut object needs it
        thread.Start();
    }

    void Done(string problem)
    {
        working = false;
        track.Visible = false;
        main.Visible = true;
        if (problem != null)
        {
            title.Text = "That didn't work";
            text.Text = problem;
            main.Text = "Try again";
            second.Visible = true;
            return;
        }
        finished = true;
#if SETUP
        title.Text = Product.Name + " is installed";
        text.Text = "Open it from the Desktop or the Start menu. Phones can connect while it is running.";
        option.Text = "Open " + Product.Name + " now";
        option.Checked = true;
        option.Visible = true;
#else
        title.Text = Product.Name + " was removed";
        text.Text = "Files you received from phones are still in their folder.";
#endif
        main.Text = "Finish";
        main.Focus();
    }

    void Finish()
    {
#if SETUP
        if (option.Checked) Process.Start(Product.Exe);
#endif
        Close();
    }
}

static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        bool silent = Array.IndexOf(args, "/S") >= 0;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
#if SETUP
        if (!Environment.Is64BitOperatingSystem)
        {
            if (!silent) MessageBox.Show(Product.Name + " needs 64-bit Windows 10 or 11.", Product.Name);
            return 1;
        }
        if (silent)
        {
            bool relaunch = Array.IndexOf(args, "/RELAUNCH") >= 0;
            int result = 0;
            try { Product.Install(!relaunch, null); }
            catch (Exception) { result = 2; } // then the old version opens again
            if (relaunch && File.Exists(Product.Exe)) Process.Start(Product.Exe);
            return result;
        }
#else
        // A running exe can't delete itself, so continue from a temporary copy.
        string self = Application.ExecutablePath;
        if (string.Equals(Path.GetDirectoryName(self), Product.Folder, StringComparison.OrdinalIgnoreCase))
        {
            string copy = Path.Combine(Path.GetTempPath(), "SendToPC-uninstall-" + Guid.NewGuid().ToString("N") + ".exe");
            File.Copy(self, copy);
            ProcessStartInfo again = new ProcessStartInfo(copy, silent ? "/S" : "");
            again.UseShellExecute = false;
            again.WorkingDirectory = Path.GetTempPath();
            using (Process process = Process.Start(again))
            {
                if (silent) Thread.Sleep(300);
            }
            return 0;
        }
        try
        {
            if (silent) { Thread.Sleep(700); Product.Remove(); return 0; }
        }
        catch (Exception) { return 2; }
        finally { if (silent) RemoveCopy(self); }
#endif
        Application.Run(new Wizard());
#if !SETUP
        RemoveCopy(self);
#endif
        return 0;
    }

#if !SETUP
    static void RemoveCopy(string path)
    {
        if (!Path.GetFileName(path).StartsWith("SendToPC-uninstall-")) return;
        ProcessStartInfo later = new ProcessStartInfo("cmd.exe", "/c ping -n 3 127.0.0.1 >nul & del \"" + path + "\"");
        later.UseShellExecute = false;
        later.CreateNoWindow = true;
        Process.Start(later);
    }
#endif
}
