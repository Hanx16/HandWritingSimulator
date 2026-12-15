using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

// A small Windows helper runs from the staging directory so the app can replace itself.
internal static class UpdateWorker {
    static void MoveFile(string from, string to, string name) {
        string dest = Path.Combine(to, name);
        Directory.CreateDirectory(Path.GetDirectoryName(dest));
        File.Move(Path.Combine(from, name), dest);
    }

    static int Main() {
        try {
            var stage = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\'));
            if (!Regex.IsMatch(stage.Name, @"^\.hws-update-[a-zA-Z0-9]{6}$")) return 1;
            string root = stage.Parent.FullName;
            string next = Path.Combine(stage.FullName, "next");
            string backup = Path.Combine(stage.FullName, "previous");
            var plan = new List<string>[] {new List<string>(),new List<string>()};
            using (var app = Process.GetProcessById(int.Parse(Console.ReadLine()))) {
                // Hold a process handle before the parent is allowed to quit.
                IntPtr handle = app.Handle;
                for (int i = 0; i < 2; ++i) {
                    string line = Console.ReadLine();
                    foreach (string name in Encoding.UTF8.GetString(Convert.FromBase64String(line)).Split('\n')) {
                        if (String.IsNullOrEmpty(name) || Path.IsPathRooted(name) ||
                            name.Contains(":") || name.Contains("\\") || name.Contains("..") ||
                            name.StartsWith("userdata",StringComparison.OrdinalIgnoreCase)) return 1;
                        plan[i].Add(name);
                    }
                }
                Console.WriteLine("READY");
                if (!app.WaitForExit(60000)) return 1;
            }
            var oldFiles = new List<string>();
            var installed = new List<string>();
            var start = new ProcessStartInfo(Path.Combine(root,"HandWritingSimulator.exe"));
            start.WorkingDirectory = root;
            start.UseShellExecute = false;
            start.EnvironmentVariables["HWS_CLEANUP"] = stage.Name;
            try {
                foreach (string name in plan[0]) {
                    MoveFile(root,backup,name);
                    oldFiles.Add(name);
                }
                foreach (string name in plan[1]) {
                    MoveFile(next,root,name);
                    installed.Add(name);
                }
                Process.Start(start);
            } catch {
                // Restore only moves that completed. Leave backup intact on a second failure.
                foreach (string name in installed) MoveFile(root,next,name);
                foreach (string name in oldFiles) MoveFile(backup,root,name);
                start.EnvironmentVariables["HWS_ROLLBACK"] = "1";
                Process.Start(start);
            }
            foreach (string dir in new string[] {backup,next}) {
                if (Directory.Exists(dir)) Directory.Delete(dir,true);
            }
            return 0;
        } catch { return 1; }
    }
}
