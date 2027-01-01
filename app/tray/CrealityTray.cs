// Creality Print AI Bridge - system tray helper.
// Shows the Creality Print icon in the notification area while Creality Print is running.
// Click / double-click restores and activates the main window; the icon disappears
// automatically when Creality Print is closed.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool BringWindowToTop(IntPtr hWnd);

    static NotifyIcon tray;
    static string crealityExe = "";
    static Icon appIcon;

    static Process FindCreality()
    {
        Process first = null;
        try
        {
            foreach (Process p in Process.GetProcessesByName("CrealityPrint"))
            {
                try
                {
                    if (p.MainWindowHandle != IntPtr.Zero) return p;
                    if (first == null) first = p;
                }
                catch { }
            }
        }
        catch { }
        return first;
    }

    static void Restore()
    {
        Process p = FindCreality();
        if (p == null) return;
        try
        {
            IntPtr h = p.MainWindowHandle;
            if (h != IntPtr.Zero)
            {
                ShowWindow(h, 9); // SW_RESTORE
                BringWindowToTop(h);
                SetForegroundWindow(h);
            }
        }
        catch { }
    }

    [STAThread]
    static void Main(string[] args)
    {
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--exe" && i + 1 < args.Length) crealityExe = args[i + 1];
        }

        bool created;
        using (Mutex mutex = new Mutex(true, "Local\\CrealityPrintAIBridgeTray", out created))
        {
            if (!created) return;

            ContextMenuStrip menu = new ContextMenuStrip();
            ToolStripMenuItem openItem = new ToolStripMenuItem("\u041e\u0442\u043a\u0440\u044b\u0442\u044c Creality Print");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { Restore(); };
            ToolStripMenuItem exitItem = new ToolStripMenuItem("\u0421\u043a\u0440\u044b\u0442\u044c \u0437\u043d\u0430\u0447\u043e\u043a");
            exitItem.Click += delegate { Application.Exit(); };
            menu.Items.Add(openItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            try
            {
                if (crealityExe == "" || !File.Exists(crealityExe))
                {
                    Process p = FindCreality();
                    if (p != null) crealityExe = p.MainModule.FileName;
                }
                if (crealityExe != "" && File.Exists(crealityExe))
                    appIcon = Icon.ExtractAssociatedIcon(crealityExe);
            }
            catch { }
            if (appIcon == null) appIcon = SystemIcons.Application;

            tray = new NotifyIcon();
            tray.Icon = appIcon;
            tray.Text = "Creality Print";
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            tray.DoubleClick += delegate { Restore(); };
            tray.MouseClick += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) Restore();
            };

            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 2000;
            timer.Tick += delegate
            {
                Process p = FindCreality();
                if (p == null)
                {
                    tray.Visible = false;
                    Application.Exit();
                    return;
                }
                try
                {
                    string title = "Creality Print";
                    if (!string.IsNullOrEmpty(p.MainWindowTitle)) title = p.MainWindowTitle;
                    if (title.Length > 60) title = title.Substring(0, 60);
                    tray.Text = title;
                }
                catch { }
            };
            timer.Start();

            Application.Run();
            tray.Visible = false;
            tray.Dispose();
        }
    }
}
