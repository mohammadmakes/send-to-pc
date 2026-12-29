// What the app and its setup share: where its data is, the signals between them, and its identity in the taskbar.
// Gives a window or a shortcut the identity of Send to PC. The app window belongs to Edge,
// so without this the taskbar shows Edge's icon and groups the window with Edge.
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.IO;
using System.Threading;

static class Identity
{
    const string Id = "SendToPC.App";

    public static readonly string DataFolder = Environment.GetEnvironmentVariable("SENDTOPC_DATA")
        ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".send-to-pc");

    public static string SignalName(string signal) { return "Local\\SendToPC-" + signal + "-" + DataFolder.ToLowerInvariant().Replace('\\', '/'); }

    // Returns false when the app is not running.
    public static bool Signal(string signal)
    {
        EventWaitHandle handle;
        if (!EventWaitHandle.TryOpenExisting(SignalName(signal), out handle)) return false;
        using (handle) return handle.Set();
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)] struct Key { public Guid Format; public uint Number; }
    [StructLayout(LayoutKind.Sequential)] struct Value { public ushort Type, A, B, C; public IntPtr Text, Rest; }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore
    {
        void GetCount(out uint count);
        void GetAt(uint index, out Key key);
        void GetValue(ref Key key, out Value value);
        void SetValue(ref Key key, ref Value value);
        void Commit();
    }

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class ShellLink { }

    [DllImport("shell32.dll", PreserveSig = false)]
    static extern void SHGetPropertyStoreForWindow(IntPtr window, ref Guid type, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref Value value);

    static Key AppKey(uint number)
    {
        Key key = new Key();
        key.Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); // System.AppUserModel
        key.Number = number;
        return key;
    }

    static void Set(IPropertyStore store, uint number, string text)
    {
        Key key = AppKey(number);
        Value value = new Value();
        value.Type = 31; // text
        value.Text = Marshal.StringToCoTaskMemUni(text);
        try { store.SetValue(ref key, ref value); } finally { PropVariantClear(ref value); }
    }

    static string Get(IPropertyStore store, uint number)
    {
        Key key = AppKey(number);
        Value value;
        store.GetValue(ref key, out value);
        try { return value.Type == 31 ? Marshal.PtrToStringUni(value.Text) : null; } finally { PropVariantClear(ref value); }
    }

    public static void GiveToWindow(IntPtr window, string exe)
    {
        Guid type = typeof(IPropertyStore).GUID;
        IPropertyStore store;
        SHGetPropertyStoreForWindow(window, ref type, out store);
        try
        {
            if (Get(store, 5) == Id) return;
            Set(store, 2, "\"" + exe + "\""); // what a pinned icon opens
            Set(store, 3, exe + ",0");        // its icon
            Set(store, 4, "Send to PC");      // its name
            Set(store, 5, Id);
            store.Commit();
        }
        finally { Marshal.ReleaseComObject(store); }
    }

    public static void GiveToShortcut(string path)
    {
        object link = new ShellLink();
        try
        {
            ((IPersistFile)link).Load(path, 2); // read and write
            Set((IPropertyStore)link, 5, Id);
            ((IPropertyStore)link).Commit();
            ((IPersistFile)link).Save(path, true);
        }
        finally { Marshal.ReleaseComObject(link); }
    }
}
