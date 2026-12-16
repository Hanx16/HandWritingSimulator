using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

// A small Windows helper runs from the staging directory so the app can replace itself.
internal static class UpdateWorker {
    static void MoveFile(string from, string to, string name) {
        string src = Path.Combine(from, name);
        string dest = Path.Combine(to, name);
        Directory.CreateDirectory(Path.GetDirectoryName(dest));
        for (int attempt = 0; ; ++attempt) {
            try {
                File.Move(src, dest);
                return;
            } catch (IOException) {
                if (attempt >= 25) throw;
                Thread.Sleep(200);
            } catch (UnauthorizedAccessException) {
                if (attempt >= 25) throw;
                Thread.Sleep(200);
            }
        }
    }

    static bool HasProcessesInRoot(string rootPrefix, string stagePrefix, int selfId) {
        Process[] list = Process.GetProcesses();
        bool found = false;
        foreach (Process proc in list) {
            try {
                if (proc.Id == selfId || proc.HasExited) continue;
                string exePath = proc.MainModule.FileName;
                if (string.IsNullOrEmpty(exePath)) continue;
                if (exePath.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase) &&
                    !exePath.StartsWith(stagePrefix, StringComparison.OrdinalIgnoreCase)) {
                    found = true;
                }
            } catch {
                // System or elevated processes may deny MainModule access.
            } finally {
                try { proc.Dispose(); } catch { }
            }
        }
        return found;
    }

    static void WaitForInstallProcesses(string root, string stagePath, int timeoutMs) {
        string rootPrefix = root.TrimEnd('\\') + "\\";
        string stagePrefix = stagePath.TrimEnd('\\') + "\\";
        int selfId = Process.GetCurrentProcess().Id;
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs) {
            if (!HasProcessesInRoot(rootPrefix, stagePrefix, selfId)) return;
            Thread.Sleep(250);
        }
    }

    static int Main() {
        try {
            var stage = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\'));
            if (!Regex.IsMatch(stage.Name, @"^\.hws-update-[a-zA-Z0-9]{6}$")) return 1;
            string root = stage.Parent.FullName;
            string next = Path.Combine(stage.FullName, "next");
            string backup = Path.Combine(stage.FullName, "previous");
            var plan = new List<string>[] { new List<string>(), new List<string>() };
            using (var app = Process.GetProcessById(int.Parse(Console.ReadLine()))) {
                // Hold a process handle before the parent is allowed to quit.
                IntPtr handle = app.Handle;
                for (int i = 0; i < 2; ++i) {
                    string line = Console.ReadLine();
                    foreach (string name in Encoding.UTF8.GetString(Convert.FromBase64String(line)).Split('\n')) {
                        if (String.IsNullOrEmpty(name) || Path.IsPathRooted(name) ||
                            name.Contains(":") || name.Contains("\\") || name.Contains("..") ||
                            name.StartsWith("userdata", StringComparison.OrdinalIgnoreCase)) return 1;
                        plan[i].Add(name);
                    }
                }
                Console.WriteLine("READY");
                if (!app.WaitForExit(60000)) return 1;
            }
            // Wait for Chromium GPU/network/renderer/crashpad children under root to release file locks.
            WaitForInstallProcesses(root, stage.FullName, 15000);

            var oldFiles = new List<string>();
            var installed = new List<string>();
            var start = new ProcessStartInfo(Path.Combine(root, "HandWritingSimulator.exe"));
            start.WorkingDirectory = root;
            start.UseShellExecute = false;
            start.EnvironmentVariables["HWS_CLEANUP"] = stage.Name;
            try {
                foreach (string name in plan[0]) {
                    MoveFile(root, backup, name);
                    oldFiles.Add(name);
                }
                foreach (string name in plan[1]) {
                    MoveFile(next, root, name);
                    installed.Add(name);
                }
                Process.Start(start);
            } catch {
                // Restore only moves that completed. Leave backup intact on a second failure.
                for (int i = installed.Count - 1; i >= 0; --i) MoveFile(root, next, installed[i]);
                for (int i = oldFiles.Count - 1; i >= 0; --i) MoveFile(backup, root, oldFiles[i]);
                start.EnvironmentVariables["HWS_ROLLBACK"] = "1";
                Process.Start(start);
            }
            foreach (string dir in new string[] { backup, next }) {
                try {
                    if (Directory.Exists(dir)) Directory.Delete(dir, true);
                } catch { }
            }
            return 0;
        } catch { return 1; }
    }
}
