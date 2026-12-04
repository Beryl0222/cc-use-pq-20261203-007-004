# 货箱接续软分配算子

这套 TypeScript 算子用来试算到达批次和接续班次的分配，给出指定边际和代价下的货量估计、目标灵敏度及可回查制品。示例使用虚构批次，输出是连续货量估计。

## 运行

```sh
npm run build
npm start -- solve examples/transfer.json /tmp/transfer.json
npm start -- verify /tmp/transfer.json
npm start -- direction examples/transfer.json examples/direction.json /tmp/transfer-direction.json
npm start -- solve examples/transfer.json /tmp/estimate.json "" "" examples/confirmed.json
npm start -- boxes /tmp/estimate.json examples/boxes.json /tmp/boxes.json
npm test
npm run acceptance
```

输入有 `left`、`right`、`arcs`、`features`、`coefficients`、`temperature` 及算例名称。两侧同名编号可用，连接编号在算例内唯一，连接两端组合不重复。只在清单的边上分配。每边代价等于基础代价与特征点积之和；最小化运输代价与熵代价之和，输出记为正值的势以温度缩放。两侧边际按各自相对误差一同核对；小于一单位的边际使用绝对误差。非零输入量最少万分之一单位。结果依稳定编号排序，方向向量也按连接编号的升序。

先通过二部流找能满足边际的可行支撑。结构零与边际为零分别报告。样本中可能有结构零上的较低代价，较低的代价仍无法挪用其他必要的货量。过大的代价差可能让实际正支撑在浮点结果中下溢，此状态保留边际诊断，无法提供有保证的梯度。

`rules` 可提供 `sweeps`、`tolerance`、`visits`、`checkEvery`。一次双侧扫描计四遍数值边访问，包括计算各侧对数和的最大值与指数累加。一项边量核对计一遍。结构预检、报告汇总和参数校对无需占用此数值预算；一般规模受输入上限约束。`checkpoint RUN OUTPUT` 导出断点，请把生成的文件作为下一次 `solve` 的第四个参数，同时提供新运行选项。断点只属于完全相同的边际、允许连接、代价和温度。

## 整箱分配

连续估计只是拟合目标，不能直接交割。`boxes ESTIMATE REQUEST OUTPUT` 在已验算的估计之上给出整箱方案：

- 请求必须给出 `acceptance`，其中 `total` 是总偏差上限，`routes` 是关注的路线，每条有 `name`、`arcs`、`limit` 和可选的 `priority`（默认 1，数值越大越优先）。`commitments` 为两侧整数承诺，缺省时按连续货量取整并标记 `derivedCommitments`；`confirmed` 是已确认到具体连接的箱数，也可以随估计留存（见下）。
- 已确认箱数固定在原连接，不再参与拆分；只有剩余货量进入整数分配。两侧承诺总量必须相等，且各节点的已装车箱数不能超过承诺，否则报告 `commitment-total-mismatch` 或 `confirmed-exceeds-commitment`。结果满足两侧守恒（`conservation` 每行的 `residual` 为零），所有新箱数都记在承诺和已装车的基础上。
- 目标不是重新求最便宜的整数流，而是让整箱方案贴近原连续结果。每条有效连接按 `|箱数-连续量|` 计入偏差，关注路线按 `priority` 加权；`weightedDistance` 与 `deviation` 分列。整数流只在连续估计的有效支撑上运行，结构零不会重新启用。
- `acceptance.status` 为 `both`、`total-only`、`route-only` 或 `neither`。若两项要求无法同时满足，`tradeoffs` 对每条关注路线分别给出两个方向：`holdRoute` 在 `limit` 下求总偏差的最小值（`objective` 为可达到值，`lowerBound` 为同一约束下的下界，`certified` 表示两端相合），`holdTotal` 在总上限下求路线偏差的最小值。`attainable` 为 `false` 时表示该上限低于整数可达的最小值，`closest`/`shortfall` 给出最接近的可达值与差额。这样可以直接回答"满足哪项时另一项至少会差多少"。
- `stability` 可给出 `window` 与可选 `arcs`。对每个接近整数边界（`|连续量-最近整数|` 小于窗口）的连接报告 `derivative`（约束雅可比给出的成本斜率，`derivativeStatus` 需为 `checked` 才可用）、`costToUpperBoundary`/`costToLowerBoundary`（把曲线推到边界所需的带符号成本改动，用于判断整数决策不稳定时应往哪个代价方向看）以及 `cell`。落在同一整数结果区间内的成本小改不应被报告为一定能减少实际箱数，因此 `sameIntegerWarrantsRelief` 恒为 `false`，只有在边界另一侧的连续估计才谈得上改变箱数。
- `solve PROBLEM OUTPUT [RULES] [CHECKPOINT] [CONFIRMED]` 的第五个参数（命令后第五项）是一份确认清单（`{"entries":[{"arc","count"}]}`，带摘要）。它随制品留存并被重放核对，只给连续报告加上 `committed` 注记，不改变连续货量。`boxes` 会读取这份清单，与请求内的 `confirmed` 合并；两边同一连接箱数不一致时拒绝。

## 分析与核对

- `compare` 比较两个已验算的分配制品。连接编号相同但两端变化时单列。
- `audit` 查看分量边际、结构零、数值预算及方向资格。`range` 接受 `{"arcs":["ax"]}`，返回逐条边在可行域的各自上下界。
- `direction` 比较成本方向解析结果、有限差分与转置内积。接收 `costDirection` 及可选的 `seed`、`step`、`solve`、`linear`。
- `adjoint` 接收 `seed` 及可选的 `solve`、`linear`，返回连接及特征方向。被约束抵消的公共特征方向为零。
- `fit` 接收 `observations` 数组，每项含 `arc`、`value`、`weight`，可同时指定系数界限、正则、步长和求解次数。断点可以继续迭代。更改观测或者代价基线后重新拟合。
- `observations` 和 `identify` 接收 `probes`，每条有 `name`、`arcs`、`measured`、`variance`。读数可以缺省成 `null`。共同边的读数在偏差报告中单列，辨识以给定有效观测额外报告局部雅可比的秩。
- `price` 对照不带熵的最小运输代价，核对温度变化的边量响应。`trace` 接受 `low`、`high`、`points`。
- `closures` 接收若干带名称的断边组，分别从相同的未执行计划重新求解。`frontier` 批量比较参数；`select` 对每组结果应用调用方的上下界后保留互不压倒的候选。
- `batch` 在一次可控预算下顺次处理多个独立算例。用 `npm start -- help` 查看所有参数。

核心入口也可通过 `artifact/run`、`support/prepare`、`support/integer`、`analysis/boxes` 和 `numeric/adjoint` 独立调用，数值求解只依赖本地数据。
