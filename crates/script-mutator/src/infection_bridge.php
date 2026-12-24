<?php
declare(strict_types=1);

// Use the PHP parser installed with Infection. The native report supplies
// start lines; a method may contain several independent operators.
use PhpParser\Node\Expr\ArrowFunction;
use PhpParser\Node\Expr\Closure;
use PhpParser\Node\Stmt\ClassMethod;
use PhpParser\Node\Stmt\Function_;
use PhpParser\NodeFinder;
use PhpParser\ParserFactory;

require getcwd() . '/vendor/autoload.php';

function functionsIn(string $code): array
{
    $nodes = (new ParserFactory())->createForNewestSupportedVersion()->parse($code);
    return (new NodeFinder())->find($nodes, static fn($n) =>
        $n instanceof ClassMethod || $n instanceof Function_ ||
        $n instanceof Closure || $n instanceof ArrowFunction
    );
}

[$script, $input, $output, $mode] = $argv;
$report = json_decode(file_get_contents($input), true, flags: JSON_THROW_ON_ERROR);
$stats = $report['stats'];
$groups = [
    'escaped' => ['escapedCount', 'MissedMutant'],
    'uncovered' => ['notCoveredCount', 'MissedMutant'],
    'killed' => ['killedCount', 'CaughtMutant'],
    'timeouted' => ['timeOutCount', 'Timeout'],
    'syntaxErrors' => ['syntaxErrorCount', 'Unviable'],
    'killedByStaticAnalysis' => ['killedByStaticAnalysisCount', 'Unviable'],
    'ignored' => ['ignoredCount', null],
];
if ($stats['errorCount'] !== 0 || $stats['skippedCount'] !== 0 || $report['errored'] !== []) {
    throw new RuntimeException('Infection reported errors or skipped mutants');
}
$prefix = getcwd() . DIRECTORY_SEPARATOR;
$files = [];
$rows = [];
$total = 0;
foreach ($groups as $group => [$counter, $outcome]) {
    if (count($report[$group]) !== $stats[$counter]) {
        throw new RuntimeException("Inconsistent Infection count for $group");
    }
    foreach ($report[$group] as $entry) {
        ++$total;
        if ($group === 'ignored') {
            continue;
        }
        $site = $entry['mutator'];
        $path = $site['originalFilePath'];
        if (!isset($files[$path])) {
            if (!str_starts_with($path, $prefix) || realpath($path) !== $path) {
                throw new RuntimeException("Source outside the project: $path");
            }
            $code = file_get_contents($path);
            $files[$path] = [$code, functionsIn($code)];
        }
        [$code, $functions] = $files[$path];
        if ($code !== $site['originalSourceCode']) {
            throw new RuntimeException("Source mismatch for $path");
        }
        $line = $site['originalStartLine'];
        $scope = [$line, $line];
        foreach ($functions as $function) {
            if ($function->getStartLine() <= $line && $line <= $function->getEndLine()) {
                $scope = [$function->getStartLine(), $function->getEndLine()];
                break;
            }
        }
        $rows[] = [
            'id' => $entry['id'], 'file' => substr($path, strlen($prefix)),
            'line' => $line, 'end' => $line, 'scope' => $scope,
            'operator' => $site['mutatorName'],
            // --dry-run labels covered sites escaped without running a mutant.
            'outcome' => $mode === 'execute' ? $outcome : null,
        ];
    }
}
if ($total !== $stats['totalMutantsCount']) {
    throw new RuntimeException('Incomplete Infection report');
}
file_put_contents($output, json_encode($rows, JSON_THROW_ON_ERROR));
