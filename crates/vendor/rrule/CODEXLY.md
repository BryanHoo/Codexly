# Codexly 使用的 RRULE 实现

源自 rust-rrule 0.14.0 的 [Jiff 移植](https://github.com/fmeringdal/rust-rrule/pull/151)，提交为 [50db3e2](https://github.com/ccope/rust-rrule/commit/50db3e275634506198cc7ed769ac7889eda7f0e6)。原上游按 Apache-2.0 或 MIT 许可分发，许可证随源码保留。

后台调度器使用库的 RRULE 迭代算法和固定 UTC+8 偏移。生产构建的 Jiff 仅启用标准库，完整时区数据用于上游库自身的测试。
