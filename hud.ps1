param([int]$ParentPid = 0, [int]$MonitorIndex = 0)
# 陪看状态 HUD：屏幕右上角只画一行「大肥鱼正在陪看中」。
# 每像素透明（UpdateLayeredWindow, per-pixel alpha）· 无边框 · 置顶 · 不抢焦点（WS_EX_NOACTIVATE + ShowWithoutActivation）· 鼠标穿透（WS_EX_TRANSPARENT）· 不进任务栏/Alt-Tab（WS_EX_TOOLWINDOW）。
# 只有一个顶层窗口、零子控件；不嵌视频/按钮/进度条。
# 命令协议（stdin 一行一条）：show / hide / exit；stdout 回：READY、HUD_SHOWN、HUD_HIDDEN、HUD_EXIT。
# 父进程（ParentPid）消失时自动退出（窗口随之消失），保证中断后不残留。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$cs = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Threading;
using System.Windows.Forms;
using System.Runtime.InteropServices;

public static class HudNative
{
    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    public struct BLENDFUNCTION { public byte BlendOp; public byte BlendFlags; public byte SourceConstantAlpha; public byte AlphaFormat; }

    [DllImport("user32.dll", SetLastError = true)] public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref Point pptDst, ref Size psize, IntPtr hdcSrc, ref Point pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hDC);
    [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
    [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr hObject);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}

public class CowatchHudContext : ApplicationContext
{
    private HudForm form;
    private const string HudText = "大肥鱼正在陪看中";
    private int parentPid;
    private int monitorIndex;
    private volatile bool shuttingDown = false;
    private System.Windows.Forms.Timer watchdog;

    private class HudForm : Form
    {
        private int monitorIndex;
        public HudForm(int monitorIndex)
        {
            this.monitorIndex = monitorIndex;
            Text = "CowatchHud";
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.Black;
            DoubleBuffered = true;
            SetStyle(ControlStyles.Opaque | ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint, true);
            LayoutToCorner();
        }
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                // WS_EX_NOACTIVATE(0x08000000) | WS_EX_LAYERED(0x00080000) | WS_EX_TRANSPARENT(0x20, mouse click-through) | WS_EX_TOOLWINDOW(0x80, no taskbar/Alt-Tab)
                cp.ExStyle |= unchecked((int)0x080800A0);
                return cp;
            }
        }
        protected override void OnPaintBackground(PaintEventArgs e) { /* content comes from UpdateLayeredWindow */ }
        protected override void OnPaint(PaintEventArgs e) { }

        public void LayoutToCorner()
        {
            using (var f = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Regular, GraphicsUnit.Point))
            using (var g = CreateGraphics())
            {
                var sz = TextRenderer.MeasureText(g, HudText, f);
                Size = new Size(sz.Width + 10, sz.Height + 4);
            }
            // 与 live_worker 的 monitorIndex 同一个排序：左→右、上→下（0=主屏，>0=副屏）。
            // 这样在副屏看视频时 HUD 也落在副屏，不占主人的主屏。
            var ordered = new List<Screen>();
            foreach (var sc in Screen.AllScreens) ordered.Add(sc);
            ordered.Sort(delegate(Screen a, Screen b) {
                int c = a.Bounds.X.CompareTo(b.Bounds.X);
                return c != 0 ? c : a.Bounds.Y.CompareTo(b.Bounds.Y);
            });
            Screen target = Screen.PrimaryScreen;
            if (monitorIndex >= 0 && monitorIndex < ordered.Count) target = ordered[monitorIndex];
            var wa = target.WorkingArea;
            Location = new Point(wa.Right - Width - 16, wa.Top + 10);
        }

        private void RenderLayered()
        {
            using (var bmp = new Bitmap(Width, Height, PixelFormat.Format32bppPArgb))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.Transparent);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    using (var f = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Regular, GraphicsUnit.Point))
                    {
                        var sz = g.MeasureString(HudText, f);
                        float x = (Width - sz.Width) / 2f, y = (Height - sz.Height) / 2f;
                        using (var shadow = new SolidBrush(Color.FromArgb(220, 8, 12, 20)))
                        using (var fg = new SolidBrush(Color.FromArgb(255, 255, 246, 222)))
                        {
                            for (int dx = -1; dx <= 1; dx++)
                                for (int dy = -1; dy <= 1; dy++)
                                    if (dx != 0 || dy != 0)
                                        g.DrawString(HudText, f, shadow, x + dx, y + dy);
                            g.DrawString(HudText, f, fg, x, y);
                        }
                    }
                }
                IntPtr hdcScreen = HudNative.GetDC(IntPtr.Zero);
                IntPtr memdc = HudNative.CreateCompatibleDC(hdcScreen);
                IntPtr hbmp = bmp.GetHbitmap(Color.FromArgb(0));
                IntPtr old = HudNative.SelectObject(memdc, hbmp);
                var size = new Size(Width, Height);
                var src = new Point(0, 0);
                var dst = new Point(Left, Top);
                var blend = new HudNative.BLENDFUNCTION();
                blend.BlendOp = 0; blend.BlendFlags = 0; blend.SourceConstantAlpha = 255; blend.AlphaFormat = 1;
                HudNative.UpdateLayeredWindow(this.Handle, hdcScreen, ref dst, ref size, memdc, ref src, 0, ref blend, 2);
                HudNative.SelectObject(memdc, old);
                HudNative.DeleteObject(hbmp);
                HudNative.DeleteDC(memdc);
                HudNative.ReleaseDC(IntPtr.Zero, hdcScreen);
            }
        }

        public void LayeredShow()
        {
            LayoutToCorner();
            RenderLayered();
            if (!Visible) Show();
            // HWND_TOPMOST without activating
            HudNative.SetWindowPos(this.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0040);
        }
    }

    public CowatchHudContext(int parentPid, int monitorIndex)
    {
        this.parentPid = parentPid;
        this.monitorIndex = monitorIndex;
        form = new HudForm(monitorIndex);
        var h = form.Handle;
        GC.KeepAlive(h);
        var th = new Thread(ReadCommands);
        th.IsBackground = true;
        th.Start();
        watchdog = new System.Windows.Forms.Timer();
        watchdog.Interval = 400;
        watchdog.Tick += delegate { if (parentPid > 0 && !ParentAlive()) { Shutdown(); } };
        watchdog.Start();
        Console.Out.WriteLine("READY");
        Console.Out.Flush();
    }

    private bool ParentAlive()
    {
        try { var p = Process.GetProcessById(parentPid); return !p.HasExited; }
        catch { return false; }
    }

    private void ReadCommands()
    {
        try
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                var cmd = line.Trim().ToLowerInvariant();
                if (cmd == "exit") { PostUi(Shutdown); break; }
                else if (cmd == "show") { PostUi(ShowHud); }
                else if (cmd == "hide") { PostUi(HideHud); }
            }
        }
        catch { }
        PostUi(Shutdown);
    }

    private void PostUi(Action a)
    {
        try
        {
            if (form != null && !form.IsDisposed && form.IsHandleCreated) form.BeginInvoke(a);
        }
        catch { }
    }

    private void ShowHud()
    {
        try
        {
            form.LayeredShow();
            Console.Out.WriteLine("HUD_SHOWN");
            Console.Out.Flush();
        }
        catch (Exception ex) { Console.Out.WriteLine("HUD_ERROR " + ex.Message); Console.Out.Flush(); }
    }

    private void HideHud()
    {
        try
        {
            if (form.Visible) form.Hide();
            Console.Out.WriteLine("HUD_HIDDEN");
            Console.Out.Flush();
        }
        catch { }
    }

    private void Shutdown()
    {
        if (shuttingDown) return;
        shuttingDown = true;
        try { if (watchdog != null) watchdog.Stop(); } catch { }
        try { if (form != null) { form.Hide(); form.Close(); form.Dispose(); } } catch { }
        try { Console.Out.WriteLine("HUD_EXIT"); Console.Out.Flush(); } catch { }
        try { ExitThread(); } catch { }
    }
}

public static class CowatchHudLauncher
{
    public static void Start(int parentPid, int monitorIndex)
    {
        try { HudNative.SetProcessDPIAware(); } catch { }
        var ctx = new CowatchHudContext(parentPid, monitorIndex);
        Application.Run(ctx);
    }
}
"@
Add-Type -TypeDefinition $cs -ReferencedAssemblies System.Windows.Forms, System.Drawing
[CowatchHudLauncher]::Start($ParentPid, $MonitorIndex)
