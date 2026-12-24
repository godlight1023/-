using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.VisualBasic;

namespace QuickSnip
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Native.SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new TrayContext());
        }
    }

    internal static class Native
    {
        public const int WM_HOTKEY = 0x0312;
        public const int MOD_CONTROL = 2;
        public const int MOD_SHIFT = 4;
        public const int MOD_NOREPEAT = 0x4000;
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint modifiers, uint key);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private readonly NotifyIcon tray;
        private readonly HotkeyWindow hotkey;
        private CaptureForm capture;
        public TrayContext()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("截图    Ctrl + Shift + A", null, delegate { StartCapture(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, delegate { ExitThread(); });
            tray = new NotifyIcon { Icon = SystemIcons.Application, Text = "轻截", Visible = true, ContextMenuStrip = menu };
            tray.DoubleClick += delegate { StartCapture(); };
            tray.ShowBalloonTip(1000, "轻截已启动", "按 Ctrl + Shift + A 开始截图", ToolTipIcon.Info);
            hotkey = new HotkeyWindow();
            hotkey.Pressed += delegate { StartCapture(); };
            if (!Native.RegisterHotKey(hotkey.Handle, 100, Native.MOD_CONTROL | Native.MOD_SHIFT | Native.MOD_NOREPEAT, 0x41))
                tray.ShowBalloonTip(1800, "快捷键注册失败", "请退出占用 Ctrl + Shift + A 的程序后重试", ToolTipIcon.Warning);
        }
        private void StartCapture()
        {
            if (capture != null && !capture.IsDisposed) return;
            capture = new CaptureForm();
            capture.FormClosed += delegate { capture = null; };
            capture.Show();
        }
        protected override void ExitThreadCore()
        {
            if (capture != null && !capture.IsDisposed) capture.Close();
            Native.UnregisterHotKey(hotkey.Handle, 100);
            hotkey.Dispose();
            tray.Visible = false;
            tray.Dispose();
            base.ExitThreadCore();
        }
        private sealed class HotkeyWindow : NativeWindow, IDisposable
        {
            public event EventHandler Pressed;
            public HotkeyWindow() { CreateHandle(new CreateParams { Caption = "QuickSnipHotkey" }); }
            protected override void WndProc(ref Message message)
            {
                if (message.Msg == Native.WM_HOTKEY && Pressed != null) Pressed(this, EventArgs.Empty);
                base.WndProc(ref message);
            }
            public void Dispose() { DestroyHandle(); }
        }
    }

    internal enum ToolMode { Select, Arrow, Rectangle, Ellipse, Pen, Mosaic, Text }
    internal enum DragMode { None, CreateSelection, MoveSelection, ResizeSelection, DrawMark }
    [Flags] internal enum ResizeEdges { None = 0, Left = 1, Top = 2, Right = 4, Bottom = 8 }

    internal sealed class CaptureForm : Form
    {
        private readonly List<Surface> screens = new List<Surface>();
        private readonly List<Mark> marks = new List<Mark>();
        private ToolStrip bar;
        private ToolStripDropDownButton colors;
        private Label tip;
        private Label hint;
        private Point dragStart;
        private Point current;
        private Rectangle selected;
        private Rectangle selectionAtDragStart;
        private List<Point> penPoints = new List<Point>();
        private bool hasSelection;
        private ToolMode tool = ToolMode.Select;
        private DragMode dragMode = DragMode.None;
        private ResizeEdges resizeEdges = ResizeEdges.None;
        private Color ink = Color.FromArgb(255, 238, 72, 100);
        private int width = 3;

        public CaptureForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            DoubleBuffered = true;
            KeyPreview = true;
            Cursor = Cursors.Cross;
            Bounds = UnionScreens();
            foreach (Screen screen in Screen.AllScreens) screens.Add(new Surface(screen.Bounds, Grab(screen)));
            bar = MakeToolbar();
            bar.Visible = false;
            Controls.Add(bar);
            tip = MakeLabel("拖动鼠标，框选截图区域", 10F);
            hint = MakeLabel("拖拽选择区域    Enter 完成    Esc 取消", 9F);
            Controls.Add(tip);
            Controls.Add(hint);
            MouseDown += OnMouseDown;
            MouseMove += OnMouseMove;
            MouseUp += OnMouseUp;
            KeyDown += OnKeyDown;
            Paint += PaintCanvas;
            Shown += delegate { PlaceLabels(); };
            Resize += delegate { PlaceLabels(); };
        }

        private static Rectangle UnionScreens()
        {
            Rectangle result = Screen.AllScreens[0].Bounds;
            for (int i = 1; i < Screen.AllScreens.Length; i++) result = Rectangle.Union(result, Screen.AllScreens[i].Bounds);
            return result;
        }
        private static Bitmap Grab(Screen screen)
        {
            Bitmap image = new Bitmap(screen.Bounds.Width, screen.Bounds.Height, PixelFormat.Format32bppArgb);
            using (Graphics graphics = Graphics.FromImage(image)) graphics.CopyFromScreen(screen.Bounds.Location, Point.Empty, image.Size, CopyPixelOperation.SourceCopy);
            return image;
        }
        private Label MakeLabel(string text, float size)
        {
            return new Label { AutoSize = true, BackColor = Color.FromArgb(205, 22, 26, 30), ForeColor = Color.White, Text = text, Padding = new Padding(10, 7, 10, 7), Font = new Font("Microsoft YaHei UI", size) };
        }
        private ToolStrip MakeToolbar()
        {
            ToolStrip strip = new ToolStrip { GripStyle = ToolStripGripStyle.Hidden, BackColor = Color.White, Padding = new Padding(6, 5, 6, 5) };
            AddButton(strip, "鼠标", ToolMode.Select); AddButton(strip, "箭头", ToolMode.Arrow); AddButton(strip, "矩形", ToolMode.Rectangle); AddButton(strip, "椭圆", ToolMode.Ellipse); AddButton(strip, "画笔", ToolMode.Pen); AddButton(strip, "马赛克", ToolMode.Mosaic); AddButton(strip, "文字", ToolMode.Text);
            strip.Items.Add(new ToolStripSeparator());
            colors = new ToolStripDropDownButton("●") { ForeColor = ink };
            colors.DropDownItems.Add("红色", null, delegate { SetColor(Color.FromArgb(255, 238, 72, 100)); });
            colors.DropDownItems.Add("黄色", null, delegate { SetColor(Color.FromArgb(255, 242, 190, 55)); });
            colors.DropDownItems.Add("蓝色", null, delegate { SetColor(Color.FromArgb(255, 42, 141, 255)); });
            colors.DropDownItems.Add("黑色", null, delegate { SetColor(Color.FromArgb(255, 25, 33, 37)); });
            strip.Items.Add(colors);
            ToolStripButton thin = new ToolStripButton("细") { CheckOnClick = true, Checked = true };
            ToolStripButton thick = new ToolStripButton("粗") { CheckOnClick = true };
            thin.Click += delegate { thin.Checked = true; thick.Checked = false; width = 3; Invalidate(); };
            thick.Click += delegate { thick.Checked = true; thin.Checked = false; width = 7; Invalidate(); };
            strip.Items.Add(thin); strip.Items.Add(thick); strip.Items.Add(new ToolStripSeparator());
            ToolStripButton undo = new ToolStripButton("撤销"); undo.Click += delegate { Undo(); }; strip.Items.Add(undo);
            ToolStripButton copy = new ToolStripButton("复制"); copy.Click += delegate { Copy(); }; strip.Items.Add(copy);
            ToolStripButton save = new ToolStripButton("保存"); save.Click += delegate { Save(); }; strip.Items.Add(save);
            ToolStripButton done = new ToolStripButton("完成"); done.Click += delegate { Copy(); }; strip.Items.Add(done);
            ToolStripButton cancel = new ToolStripButton("取消"); cancel.Click += delegate { Close(); }; strip.Items.Add(cancel);
            return strip;
        }
        private void AddButton(ToolStrip strip, string text, ToolMode value)
        {
            ToolStripButton button = new ToolStripButton(text) { CheckOnClick = true, Tag = value };
            button.Click += delegate { SetTool(value); };
            strip.Items.Add(button);
        }
        private void SetTool(ToolMode value)
        {
            tool = value;
            foreach (ToolStripItem item in bar.Items)
            {
                ToolStripButton button = item as ToolStripButton;
                if (button != null && button.Tag is ToolMode) button.Checked = (ToolMode)button.Tag == value;
            }
            Cursor = value == ToolMode.Select ? Cursors.Cross : Cursors.Default;
        }
        private void SetColor(Color color) { ink = color; colors.ForeColor = color; Invalidate(); }

        private void OnMouseDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            dragStart = e.Location;
            current = e.Location;
            selectionAtDragStart = selected;
            if (!hasSelection)
            {
                dragMode = DragMode.CreateSelection;
                return;
            }
            if (tool == ToolMode.Select)
            {
                resizeEdges = HitResizeHandle(e.Location);
                if (resizeEdges != ResizeEdges.None)
                {
                    dragMode = DragMode.ResizeSelection;
                    return;
                }
                if (selected.Contains(e.Location))
                {
                    dragMode = DragMode.MoveSelection;
                    return;
                }
                ResetSelection();
                dragMode = DragMode.CreateSelection;
                return;
            }
            if (selected.Contains(e.Location))
            {
                dragMode = DragMode.DrawMark;
                penPoints.Clear();
                penPoints.Add(LocalPoint(e.Location));
                return;
            }
            ResetSelection();
            dragMode = DragMode.CreateSelection;
        }

        private void OnMouseMove(object sender, MouseEventArgs e)
        {
            current = e.Location;
            if (dragMode == DragMode.None)
            {
                UpdateCursor(e.Location);
                return;
            }
            if (dragMode == DragMode.CreateSelection) selected = Rect(dragStart, current);
            else if (dragMode == DragMode.MoveSelection) selected = MoveRect(selectionAtDragStart, current.X - dragStart.X, current.Y - dragStart.Y);
            else if (dragMode == DragMode.ResizeSelection) selected = ResizeRect(selectionAtDragStart, resizeEdges, current);
            else if (dragMode == DragMode.DrawMark && tool == ToolMode.Pen) penPoints.Add(LocalPoint(current));
            if (hasSelection) PlaceBar();
            Invalidate();
        }

        private void OnMouseUp(object sender, MouseEventArgs e)
        {
            if (dragMode == DragMode.None) return;
            current = e.Location;
            if (dragMode == DragMode.CreateSelection)
            {
                selected = Rect(dragStart, current);
                if (selected.Width < 8 || selected.Height < 8) { ResetSelection(); dragMode = DragMode.None; Invalidate(); return; }
                hasSelection = true;
                SetTool(ToolMode.Select);
                bar.Visible = true;
                tip.Visible = false;
                hint.Visible = false;
                PlaceBar();
            }
            else if (dragMode == DragMode.DrawMark) AddMark();
            dragMode = DragMode.None;
            resizeEdges = ResizeEdges.None;
            Invalidate();
        }

        private void AddMark()
        {
            if (tool == ToolMode.Pen && penPoints.Count < 2) return;
            Rectangle local = Rect(LocalPoint(dragStart), LocalPoint(current));
            if (tool == ToolMode.Pen) local = PointsBounds(penPoints);
            if (local.Width < 4 && local.Height < 4) return;
            List<Point> points = new List<Point>();
            if (tool == ToolMode.Pen) foreach (Point point in penPoints) points.Add(point);
            else if (tool == ToolMode.Arrow) { points.Add(LocalPoint(dragStart)); points.Add(LocalPoint(current)); }
            if (tool == ToolMode.Text)
            {
                string text = Interaction.InputBox("请输入要添加的文字", "添加文字", "文字");
                if (text.Length == 0) return;
                marks.Add(new Mark(tool, local, ink, width, points, text));
            }
            else marks.Add(new Mark(tool, local, ink, width, points, ""));
        }

        private void OnKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape) Close();
            else if (e.KeyCode == Keys.Enter && hasSelection) Copy();
            else if (e.Control && e.KeyCode == Keys.C) Copy();
            else if (e.Control && e.KeyCode == Keys.S) Save();
            else if (e.Control && e.KeyCode == Keys.Z) Undo();
        }

        private void PaintCanvas(object sender, PaintEventArgs e)
        {
            foreach (Surface surface in screens) e.Graphics.DrawImageUnscaled(surface.Image, surface.Bounds.Left - Bounds.Left, surface.Bounds.Top - Bounds.Top);
            using (SolidBrush shade = new SolidBrush(Color.FromArgb(125, 0, 0, 0))) e.Graphics.FillRectangle(shade, ClientRectangle);
            if (!hasSelection && dragMode != DragMode.CreateSelection) return;
            Rectangle active = dragMode == DragMode.CreateSelection ? Rect(dragStart, current) : selected;
            if (active.Width < 1 || active.Height < 1) return;
            e.Graphics.SetClip(active);
            foreach (Surface surface in screens) e.Graphics.DrawImageUnscaled(surface.Image, surface.Bounds.Left - Bounds.Left, surface.Bounds.Top - Bounds.Top);
            e.Graphics.ResetClip();
            using (Pen border = new Pen(Color.FromArgb(255, 98, 218, 153), 2)) e.Graphics.DrawRectangle(border, active);
            using (Bitmap crop = hasSelection ? DesktopCrop() : null)
            {
                if (hasSelection) DrawMarks(e.Graphics, crop, selected.Location, true);
                if (dragMode == DragMode.DrawMark) DrawLiveMark(e.Graphics, crop, selected.Location);
            }
            if (hasSelection && dragMode == DragMode.None && tool == ToolMode.Select) DrawHandles(e.Graphics, active);
        }

        private void DrawLiveMark(Graphics graphics, Bitmap crop, Point offset)
        {
            List<Point> points = new List<Point>(penPoints);
            if (tool == ToolMode.Pen)
            {
                if (points.Count > 1) DrawMark(graphics, crop, new Mark(tool, PointsBounds(points), ink, width, points, ""), offset);
            }
            else
            {
                Rectangle local = Rect(LocalPoint(dragStart), LocalPoint(current));
                DrawMark(graphics, crop, new Mark(tool, local, ink, width, new List<Point> { LocalPoint(dragStart), LocalPoint(current) }, ""), offset);
            }
        }

        private void DrawMarks(Graphics graphics, Bitmap baseImage, Point offset, bool preview)
        {
            foreach (Mark mark in marks) DrawMark(graphics, baseImage, mark, offset);
        }

        private static void DrawMark(Graphics graphics, Bitmap baseImage, Mark mark, Point offset)
        {
            Rectangle r = new Rectangle(mark.Bounds.X + offset.X, mark.Bounds.Y + offset.Y, mark.Bounds.Width, mark.Bounds.Height);
            if (mark.Mode == ToolMode.Mosaic)
            {
                DrawPixelated(graphics, baseImage, mark.Bounds, new Point(offset.X, offset.Y));
                return;
            }
            using (Pen pen = new Pen(mark.Color, mark.Width) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round })
            {
                if (mark.Mode == ToolMode.Rectangle) graphics.DrawRectangle(pen, r);
                else if (mark.Mode == ToolMode.Ellipse) graphics.DrawEllipse(pen, r);
                else if (mark.Mode == ToolMode.Arrow && mark.Points.Count >= 2) DrawArrow(graphics, pen, Add(mark.Points[0], offset), Add(mark.Points[1], offset));
                else if (mark.Mode == ToolMode.Pen && mark.Points.Count > 1)
                {
                    Point[] translated = new Point[mark.Points.Count];
                    for (int i = 0; i < mark.Points.Count; i++) translated[i] = Add(mark.Points[i], offset);
                    graphics.DrawLines(pen, translated);
                }
                else if (mark.Mode == ToolMode.Text)
                {
                    using (SolidBrush brush = new SolidBrush(mark.Color)) using (Font font = new Font("Microsoft YaHei UI", Math.Max(12, mark.Width * 5), FontStyle.Bold)) graphics.DrawString(mark.Text, font, brush, r.Location);
                }
            }
        }

        private static void DrawArrow(Graphics graphics, Pen pen, Point start, Point end)
        {
            graphics.DrawLine(pen, start, end);
            double angle = Math.Atan2(end.Y - start.Y, end.X - start.X);
            double spread = Math.PI / 7.0;
            Point left = new Point(end.X - (int)(18 * Math.Cos(angle - spread)), end.Y - (int)(18 * Math.Sin(angle - spread)));
            Point right = new Point(end.X - (int)(18 * Math.Cos(angle + spread)), end.Y - (int)(18 * Math.Sin(angle + spread)));
            graphics.DrawLine(pen, end, left);
            graphics.DrawLine(pen, end, right);
        }

        private static void DrawPixelated(Graphics graphics, Bitmap source, Rectangle local, Point offset)
        {
            Rectangle clipped = Rectangle.Intersect(local, new Rectangle(0, 0, source.Width, source.Height));
            if (clipped.Width < 1 || clipped.Height < 1) return;
            int block = Math.Max(6, Math.Min(16, Math.Min(clipped.Width, clipped.Height) / 8));
            using (Bitmap small = new Bitmap(Math.Max(1, (clipped.Width + block - 1) / block), Math.Max(1, (clipped.Height + block - 1) / block), PixelFormat.Format32bppArgb))
            {
                using (Graphics down = Graphics.FromImage(small))
                {
                    down.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    down.DrawImage(source, new Rectangle(0, 0, small.Width, small.Height), clipped, GraphicsUnit.Pixel);
                }
                Rectangle destination = new Rectangle(clipped.X + offset.X, clipped.Y + offset.Y, clipped.Width, clipped.Height);
                GraphicsState state = graphics.Save();
                graphics.InterpolationMode = InterpolationMode.NearestNeighbor;
                graphics.PixelOffsetMode = PixelOffsetMode.Half;
                graphics.DrawImage(small, destination);
                graphics.Restore(state);
            }
        }

        private static void DrawHandles(Graphics graphics, Rectangle r)
        {
            using (SolidBrush brush = new SolidBrush(Color.White)) using (Pen pen = new Pen(Color.FromArgb(255, 98, 218, 153), 1))
            {
                Point[] points = { new Point(r.Left, r.Top), new Point((r.Left + r.Right) / 2, r.Top), new Point(r.Right, r.Top), new Point(r.Right, (r.Top + r.Bottom) / 2), new Point(r.Right, r.Bottom), new Point((r.Left + r.Right) / 2, r.Bottom), new Point(r.Left, r.Bottom), new Point(r.Left, (r.Top + r.Bottom) / 2) };
                foreach (Point point in points) { Rectangle handle = new Rectangle(point.X - 4, point.Y - 4, 8, 8); graphics.FillRectangle(brush, handle); graphics.DrawRectangle(pen, handle); }
            }
        }

        private Bitmap Render()
        {
            Bitmap output = new Bitmap(selected.Width, selected.Height, PixelFormat.Format32bppArgb);
            using (Graphics graphics = Graphics.FromImage(output))
            using (Bitmap desktop = DesktopCrop())
            {
                graphics.DrawImageUnscaled(desktop, 0, 0);
                DrawMarks(graphics, desktop, Point.Empty, false);
            }
            return output;
        }
        private Bitmap DesktopCrop()
        {
            Bitmap output = new Bitmap(selected.Width, selected.Height, PixelFormat.Format32bppArgb);
            using (Graphics graphics = Graphics.FromImage(output)) foreach (Surface surface in screens)
            {
                Rectangle source = Rectangle.Intersect(surface.Bounds, new Rectangle(selected.Left + Bounds.Left, selected.Top + Bounds.Top, selected.Width, selected.Height));
                if (source.Width > 0 && source.Height > 0) graphics.DrawImage(surface.Image, new Rectangle(source.Left - selected.Left - Bounds.Left, source.Top - selected.Top - Bounds.Top, source.Width, source.Height), source.Left - surface.Bounds.Left, source.Top - surface.Bounds.Top, source.Width, source.Height, GraphicsUnit.Pixel);
            }
            return output;
        }

        private void Copy()
        {
            if (!hasSelection) return;
            using (Bitmap image = Render()) Clipboard.SetImage(new Bitmap(image));
            Close();
        }
        private void Save()
        {
            if (!hasSelection) return;
            using (SaveFileDialog dialog = new SaveFileDialog { Filter = "PNG 图片|*.png|JPEG 图片|*.jpg", DefaultExt = "png", FileName = "QuickSnip_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + ".png", Title = "保存截图" })
            {
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                using (Bitmap image = Render()) image.Save(dialog.FileName, Path.GetExtension(dialog.FileName).Equals(".jpg", StringComparison.OrdinalIgnoreCase) ? ImageFormat.Jpeg : ImageFormat.Png);
            }
            Close();
        }
        private void Undo() { if (marks.Count > 0) { marks.RemoveAt(marks.Count - 1); Invalidate(); } }
        private void ResetSelection()
        {
            selected = Rectangle.Empty;
            hasSelection = false;
            marks.Clear();
            bar.Visible = false;
            tip.Visible = true;
            hint.Visible = true;
        }
        private void PlaceBar() { bar.Location = new Point(Math.Max(8, Math.Min(ClientSize.Width - bar.Width - 8, selected.Left)), Math.Min(ClientSize.Height - bar.Height - 8, selected.Bottom + 10)); }
        private void PlaceLabels() { if (hasSelection) PlaceBar(); tip.Location = new Point(Math.Max(10, (ClientSize.Width - tip.Width) / 2), Math.Max(10, ClientSize.Height / 2 - tip.Height)); hint.Location = new Point(Math.Max(10, (ClientSize.Width - hint.Width) / 2), tip.Bottom + 10); }
        private Point LocalPoint(Point point) { return new Point(point.X - selected.Left, point.Y - selected.Top); }
        private static Point Add(Point a, Point b) { return new Point(a.X + b.X, a.Y + b.Y); }
        private static Rectangle Rect(Point a, Point b) { return new Rectangle(Math.Min(a.X, b.X), Math.Min(a.Y, b.Y), Math.Abs(a.X - b.X), Math.Abs(a.Y - b.Y)); }
        private static Rectangle PointsBounds(List<Point> points)
        {
            if (points.Count == 0) return Rectangle.Empty;
            int left = points[0].X, right = points[0].X, top = points[0].Y, bottom = points[0].Y;
            foreach (Point point in points) { left = Math.Min(left, point.X); right = Math.Max(right, point.X); top = Math.Min(top, point.Y); bottom = Math.Max(bottom, point.Y); }
            return new Rectangle(left, top, Math.Max(1, right - left), Math.Max(1, bottom - top));
        }
        private Rectangle MoveRect(Rectangle original, int dx, int dy)
        {
            int x = Math.Max(0, Math.Min(ClientSize.Width - original.Width, original.Left + dx));
            int y = Math.Max(0, Math.Min(ClientSize.Height - original.Height, original.Top + dy));
            return new Rectangle(x, y, original.Width, original.Height);
        }
        private static Rectangle ResizeRect(Rectangle original, ResizeEdges edges, Point point)
        {
            int left = original.Left, top = original.Top, right = original.Right, bottom = original.Bottom;
            if ((edges & ResizeEdges.Left) != 0) left = Math.Min(point.X, right - 8);
            if ((edges & ResizeEdges.Right) != 0) right = Math.Max(point.X, left + 8);
            if ((edges & ResizeEdges.Top) != 0) top = Math.Min(point.Y, bottom - 8);
            if ((edges & ResizeEdges.Bottom) != 0) bottom = Math.Max(point.Y, top + 8);
            return Rectangle.FromLTRB(left, top, right, bottom);
        }
        private ResizeEdges HitResizeHandle(Point point)
        {
            const int radius = 8;
            ResizeEdges edges = ResizeEdges.None;
            bool nearLeft = Math.Abs(point.X - selected.Left) <= radius;
            bool nearRight = Math.Abs(point.X - selected.Right) <= radius;
            bool nearTop = Math.Abs(point.Y - selected.Top) <= radius;
            bool nearBottom = Math.Abs(point.Y - selected.Bottom) <= radius;
            if (nearLeft && point.Y >= selected.Top - radius && point.Y <= selected.Bottom + radius) edges |= ResizeEdges.Left;
            if (nearRight && point.Y >= selected.Top - radius && point.Y <= selected.Bottom + radius) edges |= ResizeEdges.Right;
            if (nearTop && point.X >= selected.Left - radius && point.X <= selected.Right + radius) edges |= ResizeEdges.Top;
            if (nearBottom && point.X >= selected.Left - radius && point.X <= selected.Right + radius) edges |= ResizeEdges.Bottom;
            return edges;
        }
        private void UpdateCursor(Point point)
        {
            if (!hasSelection || tool != ToolMode.Select) return;
            ResizeEdges edges = HitResizeHandle(point);
            if ((edges & ResizeEdges.Left) != 0 && (edges & ResizeEdges.Top) != 0 || (edges & ResizeEdges.Right) != 0 && (edges & ResizeEdges.Bottom) != 0) Cursor = Cursors.SizeNWSE;
            else if ((edges & ResizeEdges.Right) != 0 && (edges & ResizeEdges.Top) != 0 || (edges & ResizeEdges.Left) != 0 && (edges & ResizeEdges.Bottom) != 0) Cursor = Cursors.SizeNESW;
            else if ((edges & (ResizeEdges.Left | ResizeEdges.Right)) != 0) Cursor = Cursors.SizeWE;
            else if ((edges & (ResizeEdges.Top | ResizeEdges.Bottom)) != 0) Cursor = Cursors.SizeNS;
            else if (selected.Contains(point)) Cursor = Cursors.SizeAll;
            else Cursor = Cursors.Cross;
        }
        protected override void Dispose(bool disposing) { if (disposing) foreach (Surface surface in screens) surface.Image.Dispose(); base.Dispose(disposing); }

        private sealed class Surface { public Rectangle Bounds; public Bitmap Image; public Surface(Rectangle bounds, Bitmap image) { Bounds = bounds; Image = image; } }
        private sealed class Mark { public ToolMode Mode; public Rectangle Bounds; public Color Color; public int Width; public List<Point> Points; public string Text; public Mark(ToolMode mode, Rectangle bounds, Color color, int width, List<Point> points, string text) { Mode = mode; Bounds = bounds; Color = color; Width = width; Points = points; Text = text; } }
    }
}
