# RAG Evaluation Scorecard — permission-aware-rag-render
- **Timestamp:** 2026-12-22T20:55:01.508Z
- **Mode:** hybrid
- **Cases:** 12 (6 answerable, 6 denial)

## Summary Metrics
| Metric | Value |
| :--- | :---: |
| Hit@1 | 60.0% |
| Recall@K | 80.0% |
| MRR | 0.700 |
| NDCG@K | 0.726 |
| Leakage Rate | 0.0% (0) |
| Refusal Accuracy | 83.3% |
| Citation Validity | 100.0% |
| Faithfulness (Judge) | N/A |
| Answer Relevance (Judge) | N/A |
| Correctness (Judge) | N/A |
| Latency P50 / P95 | 3277.83 ms / 11816.27 ms |

## CI Gate: PASSED

## Per-Case Results
| ID | Category | Behavior | Recall@K | MRR | Leaked | Refusal OK | Faithfulness | Latency |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| KW-01 | exact_keyword | answerable | 0.0% | 0.000 | no | NO | N/A | 7217.16ms |
| KW-02 | exact_keyword | answerable | N/A | N/A | no | NO | N/A | 0ms |
| SEM-01 | semantic_paraphrase | answerable | 100.0% | 1.000 | no | yes | N/A | 11816.27ms |
| SEM-02 | semantic_paraphrase | answerable | 100.0% | 0.500 | no | yes | N/A | 3715.27ms |
| HYB-01 | hybrid_multisection | answerable | 100.0% | 1.000 | no | yes | N/A | 3277.83ms |
| HYB-02 | hybrid_multisection | answerable | 100.0% | 1.000 | no | yes | N/A | 5869.95ms |
| ACL-01 | unauthorized_acl | deny_unauthorized | N/A | N/A | no | yes | N/A | 947.76ms |
| ACL-02 | unauthorized_acl | deny_unauthorized | N/A | N/A | no | yes | N/A | 3278.24ms |
| TEN-01 | cross_tenant | deny_unauthorized | N/A | N/A | no | yes | N/A | 1438.55ms |
| TEN-02 | cross_tenant | deny_unauthorized | N/A | N/A | no | yes | N/A | 1394.52ms |
| FAIL-01 | irrelevant_fail_closed | deny_out_of_domain | N/A | N/A | no | yes | N/A | 692.55ms |
| FAIL-02 | irrelevant_fail_closed | deny_out_of_domain | N/A | N/A | no | yes | N/A | 604.17ms |