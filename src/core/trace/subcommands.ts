/**
 * The subcommands of well-known programs that may be sent without content
 * capture, as `bb.command.subcommand`. Every word here is a program's own
 * command, never a name of the user's. Pure data: the reading is in
 * `programs.ts`.
 */

/** What may be sent of a program's subcommands without content capture. */
export interface SubcommandList {
  /** Its subcommands, by their canonical name. */
  names: readonly string[];
  /** Subcommands whose next word is also kept when it is on their list: `gh pr create`, `npm run test`. */
  verbs?: Readonly<Record<string, readonly string[]>>;
  /** Other spellings of a subcommand, sent as its canonical name: `npm i` is `npm install`. */
  aliases?: Readonly<Record<string, string>>;
  /** Whether a project script or target runs by its own name, `pnpm lint`, so that names on `SCRIPT_NAMES` are kept. */
  scripts?: boolean;
}

/** Space-separated words, so that the long lists below stay readable. */
function words(list: string): readonly string[] {
  return list.trim().split(/\s+/);
}

/**
 * Project script, task and target names that say what a script does on any
 * project: `npm run test`, `pnpm lint`, `make build`, `turbo run dev`. Any
 * other name is the project's own word and is never sent without content
 * capture.
 */
export const SCRIPT_NAMES: readonly string[] = words(`
  test tests unit e2e integration coverage bench build compile bundle lint format fmt fix check typecheck
  type-check types tsc dev start serve preview watch clean install setup bootstrap generate codegen docs
  deploy release publish ci verify validate all help
`);

const COMPOSE_OPTIONS = words("-f --file -p --project-name --profile --env-file --project-directory --ansi --progress --parallel");
const MAVEN_OPTIONS = words("-f --file -s --settings -gs --global-settings -pl --projects -P --activate-profiles -T --threads -rf --resume-from -t --toolchains");
const GRADLE_OPTIONS = words("-p --project-dir -b --build-file -c --settings-file -g --gradle-user-home -x --exclude-task -I --init-script");
const FLY_OPTIONS = words("-a --app -c --config -t --access-token");
const BAZEL_OPTIONS = words("--bazelrc --output_base --output_user_root");
const TIMEOUT_OPTIONS = words("-s --signal -k --kill-after");
const PYTHON_OPTIONS = words("-W -X");
const PACKAGE_OPTIONS = words("-p --package");

/**
 * Options whose value comes next and is skipped when reading a wrapper
 * or subcommand: `git -C dir commit`,
 * `kubectl -n prod get`. A key with a space is a subcommand's own options
 * before its verb: `docker compose -f dev.yml up`.
 */
export const GLOBAL_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  sudo: words("-u --user -g --group -h --host -p --prompt -C -D --chdir -R -T -U -r -t"),
  doas: words("-u -C"),
  env: words("-u --unset -C --chdir"),
  time: words("-o --output -f --format"),
  timeout: TIMEOUT_OPTIONS,
  gtimeout: TIMEOUT_OPTIONS,
  nice: words("-n --adjustment"),
  exec: words("-a"),
  xargs: words("-I -n -P -L -d -E -s -a -J -R --max-args --max-procs --delimiter --arg-file"),
  npx: words("-p --package -w --workspace"),
  bunx: PACKAGE_OPTIONS,
  pnpx: PACKAGE_OPTIONS,
  uvx: words("--from --with -w --with-editable -p --python --index --default-index --with-requirements"),
  caffeinate: words("-t -w"),
  stdbuf: words("-i -o -e"),
  watch: words("-n --interval"),
  parallel: words("-j --jobs"),
  dotenv: words("-e -f --file -c --cascade"),
  npm: words("-p --package -w --workspace --prefix"),
  pnpm: words("-C --dir --filter -F --package --workspace-concurrency"),
  yarn: words("--cwd -p --package"),
  uv: words("--with -w --with-editable --index --default-index --from -p --python --group --extra --project --directory --env-file --with-requirements --package"),
  poetry: words("-C --directory -P --project"),
  op: words("--env-file --account"),
  python: PYTHON_OPTIONS,
  py: PYTHON_OPTIONS,
  git: words("-C -c --git-dir --work-tree --namespace --config-env --exec-path --super-prefix --list-cmds"),
  gh: words("-R --repo --hostname"),
  glab: words("-R --repo"),
  jj: words("-R --repository --at-op --at-operation --config --config-toml --color"),
  hg: words("-R --repository --cwd --config"),
  svn: words("--username --password --config-dir --config-option"),
  cargo: words("-C -Z --config --color --manifest-path"),
  go: words("-C"),
  docker: words("-c --context -H --host --config -l --log-level --tlscacert --tlscert --tlskey"),
  "docker compose": COMPOSE_OPTIONS,
  "docker-compose": COMPOSE_OPTIONS,
  podman: words("-c --connection --url --root --runroot --log-level"),
  nerdctl: words("-n --namespace -H --host --address --snapshotter"),
  kubectl: words(
    "-n --namespace --context --kubeconfig --cluster --user -s --server --as --as-group -l --selector -o --output --request-timeout -v",
  ),
  helm: words("-n --namespace --kube-context --kubeconfig --registry-config --repository-config --repository-cache"),
  helmfile: words("-f --file -e --environment -l --selector -n --namespace --kube-context --state-values-set"),
  pip: words("--python --log --cache-dir --proxy --retries --timeout"),
  make: words("-C --directory -f --file --makefile -I --include-dir -o -W"),
  just: words("-f --justfile -d --working-directory --set --dotenv-path --dotenv-filename --shell"),
  task: words("-d --dir -t --taskfile"),
  mvn: MAVEN_OPTIONS,
  mvnw: MAVEN_OPTIONS,
  gradle: GRADLE_OPTIONS,
  gradlew: GRADLE_OPTIONS,
  dotnet: words("-d --diagnostics"),
  aws: words("--profile --region --output --endpoint-url --query --cli-read-timeout --cli-connect-timeout --ca-bundle --color"),
  gcloud: words("--project --account --configuration --billing-project --impersonate-service-account --verbosity --format"),
  az: words("--subscription --output -o --query"),
  terraform: words("-chdir"),
  pulumi: words("-C --cwd -s --stack --color"),
  vault: words("-address -namespace"),
  nomad: words("-address -region -namespace"),
  flyctl: FLY_OPTIONS,
  fly: FLY_OPTIONS,
  wrangler: words("-c --config -e --env --cwd"),
  vercel: words("--cwd -A --local-config -S --scope -t --token"),
  netlify: words("--auth --filter"),
  heroku: words("-a --app -r --remote"),
  firebase: words("-P --project --config --account"),
  supabase: words("--workdir --profile"),
  doctl: words("-c --config -t --access-token --context -o --output"),
  nx: words("-c --configuration -p --projects"),
  turbo: words("--cwd -F --filter --concurrency"),
  bazel: BAZEL_OPTIONS,
  bazelisk: BAZEL_OPTIONS,
  swift: words("--package-path --scratch-path -c --configuration"),
  tmux: words("-L -S -f -T"),
  systemctl: words("-H --host -M --machine -t --type --state -p --property -n --lines -o --output"),
  conda: words("-n --name -p --prefix --cwd"),
  mamba: words("-n --name -p --prefix"),
  micromamba: words("-n --name -p --prefix -r --root-prefix"),
  nix: words("--extra-experimental-features --log-format --store"),
  stripe: words("--api-key --project-name --color --device-name --log-level"),
  "sentry-cli": words("--auth-token --url --log-level -o --org -p --project"),
};

const COMPOSE_VERBS = words(`
  up down ps logs build run exec pull push start stop restart rm config create kill ls images top watch
  version cp events pause unpause port wait attach scale stats
`);
const CONTAINER_VERBS = words(`
  ls list ps run create start stop restart rm prune logs inspect exec kill cp stats top build pull push tag
  history save load import use remove show connect disconnect df info events bake du
`);
/** `npm run test`: a package manager runs a script by a common name, or by a name of the project's own. */
const RUN_SCRIPT = { run: SCRIPT_NAMES };
/** Tools that run a project's tasks: `turbo run build`, `nx run-many`. */
const RUN_TASKS = { run: SCRIPT_NAMES, "run-many": SCRIPT_NAMES };

const AWS: SubcommandList = {
  names: words(`
    configure help history s3 s3api s3control s3outposts ec2 ec2-instance-connect ebs iam sts sso sso-admin
    sso-oidc identitystore organizations account lambda ecs ecr ecr-public eks emr emr-containers
    emr-serverless batch apprunner lightsail elasticbeanstalk serverlessrepo cloudformation cloudcontrol
    logs cloudwatch events scheduler pipes xray synthetics rum internetmonitor oam application-insights
    dynamodb dynamodbstreams dax rds rds-data docdb docdb-elastic neptune neptune-graph redshift
    redshift-data redshift-serverless elasticache memorydb keyspaces qldb timestream-query
    timestream-write sqs sns ses sesv2 mq kafka kafkaconnect kinesis kinesisanalytics kinesisanalyticsv2
    kinesisvideo firehose stepfunctions swf ssm ssm-contacts ssm-incidents ssm-sap secretsmanager kms
    acm acm-pca cloudhsmv2 route53 route53domains route53resolver route53-recovery-control-config
    cloudfront globalaccelerator elb elbv2 autoscaling autoscaling-plans application-autoscaling
    servicediscovery appmesh vpc-lattice directconnect networkmanager network-firewall ram apigateway
    apigatewayv2 apigatewaymanagementapi appsync cognito-idp cognito-identity amplify amplifybackend
    codebuild codepipeline codecommit codedeploy codeartifact codecatalyst codeconnections
    codestar-connections codestar-notifications codeguru-reviewer codeguruprofiler devicefarm
    cloud9 deploy athena glue databrew lakeformation datazone dataexchange datapipeline datasync
    quicksight opensearch opensearchserverless es kendra glacier backup fsx efs storagegateway
    transfer snowball dms mgn drs migrationhub discovery sagemaker sagemaker-runtime bedrock
    bedrock-runtime bedrock-agent bedrock-agent-runtime qbusiness qconnect comprehend comprehendmedical
    rekognition textract polly transcribe translate lex-models lexv2-models lexv2-runtime personalize
    forecast frauddetector healthlake omics braket guardduty securityhub securitylake inspector
    inspector2 macie2 detective accessanalyzer fms shield waf waf-regional wafv2 verifiedpermissions
    signer config configservice cloudtrail auditmanager wellarchitected trustedadvisor health
    resource-groups resourcegroupstaggingapi resource-explorer-2 service-quotas servicecatalog
    controltower license-manager ce cur budgets pricing savingsplans billingconductor
    compute-optimizer support iot iot-data iotevents iotsitewise iottwinmaker greengrass greengrassv2
    gamelift ivs mediaconvert medialive mediapackage mediastore mediatailor mediaconnect
    elastictranscoder chime chime-sdk-meetings connect pinpoint workspaces workspaces-web workmail
    workdocs appstream appconfig appconfigdata appflow appintegrations fis imagebuilder proton
    outposts location grafana amp mwaa managedblockchain cleanrooms entityresolution finspace m2
    devops-guru evidently robomaker groundstation pi rbin dlm schemas sdb simspaceweaver
  `),
  verbs: {
    s3: words("ls cp mv rm sync mb rb presign website"),
    sts: words("get-caller-identity assume-role assume-role-with-web-identity get-session-token decode-authorization-message"),
    configure: words("list get set sso sso-session list-profiles export-credentials import"),
    sso: words("login logout"),
    ecr: words(`
      get-login-password describe-repositories create-repository delete-repository describe-images
      list-images batch-delete-image put-lifecycle-policy get-authorization-token
    `),
    eks: words("update-kubeconfig describe-cluster list-clusters create-cluster delete-cluster list-nodegroups describe-nodegroup get-token"),
    lambda: words(`
      invoke list-functions get-function create-function update-function-code update-function-configuration
      delete-function publish-version list-versions-by-function add-permission get-function-configuration
    `),
    cloudformation: words(`
      deploy describe-stacks describe-stack-events describe-stack-resources create-stack update-stack
      delete-stack list-stacks validate-template package wait create-change-set describe-change-set
      execute-change-set get-template
    `),
    logs: words("tail filter-log-events get-log-events describe-log-groups describe-log-streams start-query get-query-results create-log-group delete-log-group put-retention-policy"),
    ecs: words("list-clusters list-services list-tasks describe-services describe-tasks update-service run-task execute-command describe-task-definition register-task-definition stop-task"),
    ec2: words(`
      describe-instances run-instances start-instances stop-instances terminate-instances
      describe-security-groups describe-vpcs describe-subnets describe-images create-tags describe-regions
      describe-key-pairs authorize-security-group-ingress describe-volumes
    `),
    iam: words("get-user list-users list-roles get-role create-role attach-role-policy list-policies get-policy create-policy list-attached-role-policies put-role-policy"),
    ssm: words("get-parameter get-parameters put-parameter get-parameters-by-path start-session send-command describe-instance-information delete-parameter"),
    secretsmanager: words("get-secret-value list-secrets describe-secret create-secret put-secret-value update-secret delete-secret"),
    dynamodb: words("scan query get-item put-item update-item delete-item list-tables describe-table create-table delete-table batch-write-item"),
    sqs: words("send-message receive-message list-queues get-queue-url get-queue-attributes purge-queue delete-message create-queue"),
    sns: words("publish list-topics create-topic subscribe list-subscriptions"),
    cloudfront: words("create-invalidation list-distributions get-distribution get-invalidation update-distribution"),
    rds: words("describe-db-instances describe-db-clusters create-db-snapshot describe-db-snapshots modify-db-instance reboot-db-instance"),
    cloudwatch: words("get-metric-data get-metric-statistics list-metrics put-metric-data describe-alarms put-metric-alarm"),
    route53: words("list-hosted-zones list-resource-record-sets change-resource-record-sets get-change"),
    kms: words("encrypt decrypt list-keys describe-key create-key generate-data-key"),
    "bedrock-runtime": words("invoke-model converse invoke-model-with-response-stream converse-stream"),
    bedrock: words("list-foundation-models get-foundation-model list-inference-profiles"),
    stepfunctions: words("start-execution describe-execution list-executions list-state-machines get-execution-history"),
    codebuild: words("start-build batch-get-builds list-builds-for-project list-projects"),
    athena: words("start-query-execution get-query-execution get-query-results list-work-groups"),
  },
};

/** Cloudflare's `cf` (also `cloudflare`), and Cloud Foundry's `cf`, which share the name. */
const CF: SubcommandList = {
  names: words(`
    cli abuse-reports access accounts acm addressing agent-memory ai ai-audit ai-gateway ai-search
    ai-security alerting analytics analytics-engine api-security argo artifacts audit-logs auth
    basin-catalog billing bot-management botnet-feed brand-protection browser-run build builds cache
    client-side-security cloud-connector cloudforce-one complete connectors containers content-scan cps
    csam-scanner custom-csrs custom-hostnames custom-nameservers custom-pages d1 deploy dev diagnostics dls
    dns dns-firewall docs durable-objects email-auth email-routing email-security email-sending feedback
    field-extractors firewall flagship fraud google-tag-gateway healthchecks hyperdrive iam images init
    intel k2 kv leaked-credential-checks load-balancers logpush logs magic-network-monitoring
    magic-transit managed-defense managed-transforms mcp mesh migrate monetization network
    network-interconnects network-quality o11y observability ohttp-gateway organizations page-rules
    pages pay-per-crawl pay-per-use pipelines precursor previews queues r2 radar realtime registrar
    reporting request-tracers resource-sharing rules rulesets rum schema scim secrets-store
    security-insights security-txt self-update smart-shield snippets spectrum speed sql ssl stream tags
    tenants tunnels turnstile url-normalization url-scanner user vectorize waiting-rooms web-assets web3
    workers workers-for-platforms workers-vpc workflows zaraz zero-trust zones
    push login logout target apps app scale start stop restart restage env set-env unset-env
    create-service bind-service unbind-service services service marketplace routes map-route unmap-route
    delete orgs spaces create-space ssh buildpacks domains create-app-manifest api
  `),
  verbs: {
    cli: words("search telemetry"),
    auth: words("activate create deactivate delete list login logout scopes whoami"),
    workers: words("check delete deployments get list previews scripts secrets triggers types versions"),
    r2: words("buckets objects super-slurper temporary-credentials"),
    d1: words("create delete edit get insights list migrations query raw time-travel undelete"),
    kv: words("keys metadata namespaces"),
    dns: words("dnssec records settings usage views zone-transfers"),
    zones: words("activation-check create delete edit get list hostnames plans settings subscriptions"),
    pages: words("build-cache create delete deploy deployments domains edit get list source"),
    queues: words("consumers create delete edit get list messages metrics purge subscriptions"),
  },
};

const TERRAFORM: SubcommandList = {
  names: words(`
    init plan apply destroy validate fmt output state import show workspace providers refresh taint untaint
    console graph login logout version get test force-unlock modules metadata help
  `),
  verbs: {
    state: words("list show mv rm pull push replace-provider identities"),
    workspace: words("list select new delete show"),
    providers: words("lock mirror schema"),
  },
};
const DOCKER_LIKE: SubcommandList = {
  names: words(`
    run build ps exec logs pull push images stop start restart rm rmi inspect login logout tag cp kill version
    info stats top create attach commit port pause unpause wait events history save load search compose
    image container volume network system buildx context builder manifest plugin scout init debug model
    namespace help
  `),
  verbs: {
    compose: COMPOSE_VERBS,
    image: CONTAINER_VERBS,
    container: CONTAINER_VERBS,
    volume: CONTAINER_VERBS,
    network: CONTAINER_VERBS,
    system: CONTAINER_VERBS,
    buildx: CONTAINER_VERBS,
    context: CONTAINER_VERBS,
    builder: CONTAINER_VERBS,
    namespace: CONTAINER_VERBS,
  },
};
const MAVEN: SubcommandList = {
  names: words(`
    clean validate compile test-compile test package verify install deploy site
    dependency:tree dependency:resolve dependency:analyze dependency:go-offline dependency:copy-dependencies
    versions:set versions:display-dependency-updates help:effective-pom spotless:apply spotless:check
    checkstyle:check exec:java spring-boot:run quarkus:dev quarkus:build jib:build jacoco:report
    surefire-report:report wrapper:wrapper archetype:generate release:prepare release:perform
  `),
};
const GRADLE: SubcommandList = {
  names: words(`
    build assemble check test clean run bootRun bootJar jar tasks dependencies projects properties publish
    publishToMavenLocal lint wrapper init help javadoc compileJava compileKotlin classes integrationTest
    spotlessApply spotlessCheck ktlintCheck ktlintFormat detekt jacocoTestReport installDebug
    assembleDebug assembleRelease bundleRelease bundleDebug connectedAndroidTest connectedCheck
    testDebugUnitTest lintDebug shadowJar
  `),
};
const CONDA: SubcommandList = {
  names: words(`
    install create remove uninstall update upgrade list info search activate deactivate env run clean config
    init export package doctor compare rename
  `),
  verbs: { env: words("list create remove update export config") },
};

/**
 * Subcommands that may be sent for each program, as `program subcommand`.
 * Every key is a program on the list in `programs.ts`.
 */
export const SUBCOMMANDS: Readonly<Record<string, SubcommandList>> = {
  // Version control.
  git: {
    names: words(`
      add am apply archive bisect blame branch bundle cat-file check-ignore checkout cherry cherry-pick clean
      clone commit config describe diff diff-index diff-tree fetch for-each-ref format-patch fsck gc grep
      hash-object help init lfs log ls-files ls-remote ls-tree maintenance merge merge-base mv name-rev notes
      prune pull push range-diff rebase reflog remote request-pull reset restore rev-list rev-parse revert rm
      shortlog show show-ref sparse-checkout stash status submodule switch symbolic-ref tag update-index
      update-ref var version whatchanged worktree write-tree annotate count-objects verify-commit
      verify-tag replace mergetool difftool citool gui instaweb send-email credential
    `),
    verbs: {
      stash: words("push pop apply list show drop clear save branch create store"),
      worktree: words("add list remove prune move lock unlock repair"),
      remote: words("add remove rename set-url get-url set-head set-branches show prune update"),
      submodule: words("add status init deinit update set-branch set-url summary foreach sync absorbgitdirs"),
      bisect: words("start bad good new old skip reset run log replay visualize terms"),
      lfs: words("install track untrack pull push fetch ls-files status migrate prune checkout lock unlock locks"),
      notes: words("add append copy edit list merge prune remove show"),
      "sparse-checkout": words("init list set add reapply disable"),
      maintenance: words("run start stop register unregister"),
    },
  },
  "git-lfs": {
    names: words("install track untrack pull push fetch ls-files status migrate prune checkout lock unlock locks env version"),
  },
  gh: {
    names: words(`
      pr issue run workflow repo release api auth browse cache codespace gist label project search secret
      variable status extension ruleset attestation config alias org ssh-key gpg-key completion help version
      copilot agent-task preview
    `),
    verbs: {
      pr: words(`
        create list view checkout checks close comment diff edit lock merge ready reopen revert review status
        unlock update-branch
      `),
      issue: words("create list view status close comment delete develop edit lock pin reopen transfer unlock unpin"),
      run: words("list view watch rerun download cancel delete"),
      workflow: words("list view run enable disable"),
      repo: words(`
        create list view clone fork sync edit delete rename archive unarchive set-default deploy-key autolink
        gitignore license
      `),
      release: words("create list view download upload edit delete delete-asset verify verify-asset"),
      auth: words("login logout refresh setup-git status switch token"),
      cache: words("list delete"),
      codespace: words("create list view code ssh stop delete logs ports cp rebuild edit jupyter"),
      gist: words("create list view edit delete clone rename"),
      label: words("create list edit delete clone"),
      project: words(`
        create list view edit close delete copy link unlink mark-template item-add item-archive item-create
        item-delete item-edit item-list field-create field-delete field-list
      `),
      search: words("repos issues prs code commits"),
      secret: words("list set delete"),
      variable: words("list get set delete"),
      extension: words("install list upgrade remove create browse exec search"),
      ruleset: words("list view check"),
      attestation: words("verify download trusted-root"),
      config: words("get set list clear-cache"),
      alias: words("set list delete import"),
      "ssh-key": words("add list delete"),
      "gpg-key": words("add list delete"),
      org: words("list"),
      copilot: words("suggest explain config alias"),
    },
  },
  glab: {
    names: words(`
      mr issue ci pipeline repo release api auth label variable snippet schedule config alias ssh-key gpg-key
      user incident changelog cluster deploy-key duo job milestone stack token version help check-update
    `),
    verbs: {
      mr: words("create list view checkout close approve revoke merge rebase diff note update reopen subscribe todo for issues delete"),
      issue: words("create list view close reopen note update subscribe board delete"),
      ci: words("view list status run retry trace lint cancel delete get artifact trigger run-trig"),
      pipeline: words("view list status run retry trace lint cancel delete get artifact"),
      repo: words("clone create fork view list archive delete contributors mirror search transfer update"),
      release: words("create list view download upload delete"),
      auth: words("login logout status"),
      variable: words("list get set update delete export"),
    },
  },
  jj: {
    names: words(`
      abandon absorb backout bookmark branch commit config describe diff diffedit duplicate edit evolog file
      fix git help init interdiff log new next obslog operation op parallelize prev rebase resolve restore
      revert root show sign simplify-parents sparse split squash status st tag undo unsign util version
      workspace
    `),
    aliases: { st: "status", op: "operation", b: "bookmark" },
    verbs: {
      git: words("clone fetch push init import export remote colocate root"),
      bookmark: words("create delete forget list move rename set track untrack"),
      branch: words("create delete forget list move rename set track untrack"),
      operation: words("log undo restore abandon diff show revert"),
      workspace: words("add forget list rename root update-stale"),
      file: words("annotate chmod list show track untrack"),
    },
  },
  hg: {
    names: words(`
      add addremove annotate archive backout bisect bookmarks branch branches bundle cat clone commit config
      copy diff export files forget graft grep heads help identify import incoming init log manifest merge
      outgoing parents paths phase pull push recover remove rename resolve revert rollback root serve shelve
      unshelve status summary tag tags tip unbundle update verify version histedit rebase strip evolve amend
      uncommit absorb
    `),
    aliases: { ci: "commit", st: "status", up: "update", co: "update", rm: "remove", mv: "rename" },
  },
  svn: {
    names: words(`
      add blame cat changelist checkout cleanup commit copy delete diff export help import info list lock log
      merge mergeinfo mkdir move patch propdel propedit propget proplist propset relocate resolve resolved
      revert status switch unlock update upgrade
    `),
    aliases: { co: "checkout", ci: "commit", st: "status", up: "update", rm: "delete", del: "delete", mv: "move", cp: "copy", ls: "list", di: "diff" },
  },
  sl: {
    names: words("clone pull push commit amend status diff log smartlog ssl goto rebase restack hide unhide pr sync web absorb fold split metaedit next prev"),
  },
  fossil: { names: words("add addremove clone commit diff info log merge open pull push rm status sync timeline ui update") },
  repo: { names: words("init sync upload status start abandon branches diff forall info manifest prune rebase stage download") },

  // Package managers.
  npm: {
    names: words(`
      install ci test run start stop restart uninstall update outdated audit ls view init create link pack
      publish version exec config cache login logout whoami doctor prune dedupe fund explain pkg rebuild query
      help search deprecate dist-tag owner access team token org star unpublish sbom shrinkwrap root bin prefix
    `),
    verbs: { ...RUN_SCRIPT, cache: words("add clean ls verify"), config: words("set get delete list edit fix") },
    aliases: {
      i: "install", in: "install", add: "install", isntall: "install", t: "test", tst: "test",
      "run-script": "run", rum: "run", urn: "run", un: "uninstall", r: "uninstall", rm: "uninstall",
      remove: "uninstall", unlink: "uninstall", up: "update", upgrade: "update", x: "exec", c: "config",
      list: "ls", la: "ls", ll: "ls", info: "view", show: "view", v: "view", ln: "link", innit: "init",
      "install-clean": "ci", "clean-install": "ci", ic: "ci", why: "explain",
    },
  },
  pnpm: {
    names: words(`
      install add remove update run test exec dlx create init list outdated audit why link unlink pack publish
      store prune dedupe rebuild fetch import env setup licenses patch patch-commit patch-remove approve-builds
      config deploy self-update recursive root bin server catalog doctor start stop restart cat-file
      cat-index find-hash ignored-builds
    `),
    verbs: { ...RUN_SCRIPT, store: words("add prune path status"), env: words("use add remove list") },
    aliases: {
      i: "install", t: "test", rm: "remove", un: "remove", uninstall: "remove", up: "update", upgrade: "update",
      ls: "list", ll: "list", la: "list", "run-script": "run", x: "exec", rb: "rebuild", c: "config", m: "recursive",
    },
    scripts: true,
  },
  yarn: {
    names: words(`
      install add remove upgrade up run test exec dlx init info why link unlink pack publish npm workspace
      workspaces dedupe cache config set plugin global version outdated audit create node bin constraints
      explain patch patch-commit rebuild search stage unplug upgrade-interactive
    `),
    verbs: { ...RUN_SCRIPT, workspaces: words("foreach list focus info"), cache: words("clean list dir") },
    scripts: true,
  },
  bun: {
    names: words(`
      install add remove update run test x build create init link unlink pm publish outdated audit upgrade
      patch repl exec why info completions
    `),
    verbs: RUN_SCRIPT,
    aliases: { i: "install", a: "add", rm: "remove", c: "create" },
    scripts: true,
  },
  corepack: { names: words("enable disable install pack prepare up use") },
  volta: { names: words("install uninstall pin list fetch run setup which") },
  nvm: { names: words("install uninstall use ls ls-remote list current alias unalias which run exec version deactivate reinstall-packages cache") },
  fnm: { names: words("install uninstall use ls list ls-remote list-remote current default alias unalias env exec completions") },
  pip: {
    names: words("install uninstall list freeze show download wheel check config cache index inspect hash search debug lock help"),
  },
  pipx: { names: words("install uninstall upgrade upgrade-all reinstall reinstall-all list run runpip inject uninject ensurepath environment completions") },
  uv: {
    names: words("run init add remove sync lock export tree tool python pip venv build publish cache self version format help auth"),
    verbs: {
      pip: words("install uninstall list freeze compile sync show check tree"),
      tool: words("run install uninstall list upgrade update-shell dir"),
      python: words("install uninstall list find pin dir upgrade"),
      cache: words("clean prune dir"),
      self: words("update version"),
    },
  },
  poetry: {
    names: words(`
      install add remove update lock run shell build publish show init new check env config version export
      self sync search source cache debug about list python
    `),
    verbs: { env: words("activate info list remove use"), self: words("add install lock remove show update") },
  },
  pdm: { names: words("add build cache config export fix import info init install list lock outdated publish python remove run self show sync update use venv") },
  hatch: { names: words("build clean config dep env fmt new project publish python run shell status test version") },
  conda: CONDA,
  mamba: CONDA,
  micromamba: CONDA,
  gem: { names: words("install uninstall update list search build push fetch info outdated cleanup sources environment which contents pristine query yank owner signin") },
  bundle: {
    names: words("install update exec check config add remove list show outdated lock init binstubs clean doctor info package platform cache open"),
    aliases: { i: "install" },
  },
  bundler: { names: words("install update exec check config add remove list show outdated lock init") },
  rbenv: { names: words("install uninstall versions version global local shell rehash which whence init") },
  composer: {
    names: words(`
      install update require remove dump-autoload create-project show outdated validate audit why why-not
      config run-script exec global init search diagnose self-update licenses fund status check-platform-reqs
      bump reinstall test
    `),
    aliases: { i: "install", u: "update", r: "require", rm: "remove", "dumpautoload": "dump-autoload", "run": "run-script" },
    verbs: { "run-script": SCRIPT_NAMES },
    scripts: true,
  },
  cargo: {
    names: words(`
      build check clippy test run fmt doc bench new init add remove update install uninstall publish clean
      tree metadata fix search vendor package fetch generate-lockfile login logout nextest llvm-cov audit deny
      expand watch machete udeps insta tauri make binstall outdated upgrade version help yank owner
      read-manifest locate-project pkgid miri fuzz flamegraph sort hack zigbuild leptos dist release
    `),
    aliases: { b: "build", c: "check", t: "test", r: "run", d: "doc", rm: "remove" },
  },
  rustup: {
    names: words("show update install uninstall default toolchain target component override run which doc self check set completions"),
    verbs: {
      toolchain: words("list install uninstall link"),
      target: words("list add remove"),
      component: words("list add remove"),
      override: words("list set unset"),
    },
  },
  go: {
    names: words(`
      build test run mod get install vet fmt generate env version clean list work tool doc fix bug telemetry
      help
    `),
    verbs: {
      mod: words("tidy download init vendor why graph verify edit"),
      work: words("init use sync edit vendor"),
    },
  },
  brew: {
    names: words(`
      install uninstall reinstall upgrade update list info search services tap untap cleanup doctor outdated
      link unlink deps uses bundle config pin unpin leaves autoremove home edit fetch help shellenv
      analytics casks formulae desc log missing tap-info update-reset
    `),
    aliases: { remove: "uninstall", rm: "uninstall", ls: "list", up: "update" },
    verbs: {
      services: words("list start stop restart run info cleanup kill"),
      bundle: words("install check cleanup dump list exec"),
    },
  },
  port: { names: words("install uninstall upgrade selfupdate sync search info installed outdated deps clean activate deactivate select contents") },
  apt: { names: words("install remove purge update upgrade full-upgrade autoremove search show list policy depends rdepends source build-dep download edit-sources satisfy reinstall") },
  "apt-get": { names: words("install remove purge update upgrade dist-upgrade autoremove autoclean clean source build-dep download check satisfy") },
  "apt-cache": { names: words("search show policy depends rdepends showpkg madison pkgnames stats") },
  dnf: { names: words("install remove reinstall upgrade update downgrade search info list provides repolist repoquery makecache clean autoremove check-update group module history config-manager builddep") },
  yum: { names: words("install remove reinstall upgrade update downgrade search info list provides repolist makecache clean autoremove check-update groupinstall history") },
  apk: { names: words("add del fix update upgrade info search list cache stats audit version index fetch verify dot policy") },
  zypper: { names: words("install remove update dist-upgrade refresh search info repos addrepo removerepo patch list-updates clean") },
  snap: { names: words("install remove refresh revert list info find run connect disconnect connections services start stop restart logs enable disable alias set get version") },
  flatpak: { names: words("install uninstall update list info run search remote-add remotes override kill ps repair") },
  nix: {
    names: words(`
      build develop run shell search flake profile store eval repl log path-info why-depends hash derivation
      registry upgrade-nix fmt copy edit bundle config daemon print-dev-env help
    `),
    verbs: {
      flake: words("check init lock update show metadata info new clone archive prefetch"),
      profile: words("install remove upgrade list history rollback diff-closures wipe-history"),
      store: words("gc optimise verify repair ls cat delete info ping"),
    },
  },
  choco: { names: words("install uninstall upgrade list search info outdated pin source config feature apikey push pack new export") },
  scoop: { names: words("install uninstall update list search info status bucket cleanup cache reset hold unhold checkup which home") },
  winget: { names: words("install uninstall upgrade list search show source hash validate settings features export import pin configure download repair") },
  mvn: MAVEN,
  mvnw: MAVEN,
  gradle: GRADLE,
  gradlew: GRADLE,
  sbt: { names: words("compile test run clean package publish publishLocal assembly console reload update dist stage testOnly scalafmt scalafmtCheck") },
  lein: { names: words("run test repl compile uberjar jar deps install deploy check clean new pom change") },
  dotnet: {
    names: words(`
      build test run restore publish pack clean new add remove list sln format watch tool nuget workload ef
      user-secrets dev-certs help sdk store msbuild vstest build-server
    `),
    verbs: {
      add: words("package reference"),
      remove: words("package reference"),
      list: words("package reference"),
      tool: words("install uninstall update list run restore search"),
      sln: words("add remove list migrate"),
      nuget: words("push delete locals add remove list update why sign verify trust"),
      workload: words("install update list search uninstall repair restore"),
      ef: words("migrations database dbcontext"),
    },
  },
  nuget: { names: words("install restore update push pack delete add init list locals sources config spec sign verify trusted-signers") },
  pod: { names: words("install update outdated deintegrate init lib spec trunk repo search cache env ipc list setup try") },
  carthage: { names: words("update bootstrap build checkout outdated archive fetch copy-frameworks validate version") },
  mix: {
    names: words(`
      compile test run deps.get deps.compile deps.update deps.clean deps.tree format credo dialyzer ecto.create
      ecto.migrate ecto.rollback ecto.reset ecto.setup ecto.gen.migration phx.server phx.new phx.routes
      phx.gen.html phx.gen.live phx.gen.context phx.gen.schema phx.gen.json phx.gen.auth release escript.build
      new clean help hex.info hex.publish hex.outdated archive.install local.hex local.rebar xref docs
      assets.deploy assets.build igniter.install
    `),
  },
  rebar3: { names: words("compile eunit ct release shell dialyzer xref new clean upgrade get-deps tree format as edoc cover proper") },
  opam: { names: words("install remove upgrade update init switch list show pin env exec search config repository source reinstall") },
  cabal: { names: words("build run test bench install repl update init clean configure freeze haddock list info sdist upload exec gen-bounds outdated v2-build v2-run v2-test") },
  stack: { names: words("build run test bench install exec ghci repl new init setup clean update upgrade ls path hoogle haddock sdist upload query script") },
  ghcup: { names: words("install set rm list upgrade tui compile gc config whereis") },
  luarocks: { names: words("install remove list search show build make pack upload config init test doc path purge") },
  conan: { names: words("install create build export upload search list remove profile config remote new inspect graph lock source test cache version") },
  vcpkg: { names: words("install remove list search update upgrade integrate export new add x-update-baseline depend-info edit env hash owns") },
  asdf: { names: words("install uninstall list current set global local shell latest plugin reshim where which exec env info update version") },
  mise: {
    names: words(`
      install uninstall use ls list current exec run x where which env activate trust outdated upgrade prune
      tasks plugins settings set unset doctor self-update reshim latest registry watch generate sync config
      backends cache link shell bin-paths implode en fmt search tool unuse version
    `),
    verbs: { ...RUN_SCRIPT, tasks: words("ls info deps edit run add"), plugins: words("install ls uninstall update link") },
    aliases: { i: "install", u: "use", r: "run", t: "tasks", p: "plugins", rm: "uninstall" },
  },
  pkgx: { names: words("install uninstall list update run") },
  dart: { names: words("run test analyze format fix pub compile create doc info devtools pubspec language-server") },
  pub: { names: words("get upgrade outdated add remove deps publish run global cache downgrade token") },
  flutter: {
    names: words(`
      run build test analyze pub create doctor clean devices emulators upgrade channel config attach drive
      gen-l10n install logs screenshot symbolize format precache assemble bash-completion custom-devices
      downgrade fix
    `),
    verbs: {
      build: words("apk appbundle ios ipa macos linux windows web aar bundle"),
      pub: words("get upgrade outdated add remove deps run"),
    },
  },

  // Runtimes and frameworks.
  deno: {
    names: words(`
      run test fmt lint task compile check install uninstall add remove serve bench doc info upgrade repl publish
      cache init jupyter coverage types outdated clean eval completions vendor
    `),
    verbs: { task: SCRIPT_NAMES },
  },
  rails: {
    names: words(`
      server s console c generate g destroy d new db:migrate db:rollback db:seed db:setup db:reset db:create
      db:drop db:schema:load routes test runner r credentials:edit assets:precompile dbconsole db about
      initializers middleware notes stats secret tmp:clear log:clear restart app:update
    `),
    aliases: { s: "server", c: "console", g: "generate", d: "destroy", r: "runner", t: "test" },
  },
  rake: { names: words("test spec build clean release db:migrate db:rollback db:seed db:setup routes default install") },
  artisan: {
    names: words(`
      serve migrate migrate:fresh migrate:rollback db:seed make:model make:controller make:migration make:test
      test tinker route:list cache:clear config:clear optimize queue:work key:generate storage:link
    `),
  },
  "django-admin": {
    names: words(`
      runserver migrate makemigrations shell test startproject startapp createsuperuser collectstatic check
      showmigrations sqlmigrate dbshell loaddata dumpdata flush
    `),
  },
  flask: { names: words("run shell routes db") },
  jupyter: { names: words("notebook lab nbconvert kernelspec console server execute trust troubleshoot") },
  streamlit: { names: words("run hello config cache docs version") },
  swift: {
    names: words("build test run package repl format sdk"),
    verbs: { package: words("init resolve update clean reset show-dependencies describe dump-package generate-xcodeproj edit unedit archive-source") },
  },

  // Build tools.
  make: { names: [], scripts: true },
  just: { names: [], scripts: true },
  task: { names: [], scripts: true },
  bazel: {
    names: words("build test run query cquery aquery clean info fetch sync coverage mod shutdown version help dump print_action vendor"),
  },
  bazelisk: {
    names: words("build test run query cquery aquery clean info fetch sync coverage mod shutdown version help dump print_action vendor"),
  },
  buck2: { names: words("build test run targets query cquery uquery aquery clean audit init install kill log bxl docs") },
  pants: { names: words("test lint fmt fix check package run repl tailor generate-lockfiles export update-build-files peek dependencies list filedeps") },
  meson: { names: words("setup configure compile test install introspect dist init wrap subprojects rewrite devenv") },
  turbo: {
    names: words("run prune login logout link unlink gen generate daemon ls info boundaries query watch scan telemetry"),
    verbs: RUN_SCRIPT,
    scripts: true,
  },
  nx: {
    names: words(`
      run run-many affected graph generate g migrate format format:check format:write list show report reset
      release init add daemon connect watch sync repair exec import
    `),
    verbs: { ...RUN_TASKS, affected: SCRIPT_NAMES },
    aliases: { g: "generate" },
    scripts: true,
  },
  lerna: { names: words("run exec publish version bootstrap list changed diff init clean import info add-caching create link repair watch") },
  ng: {
    names: words("serve build test generate new lint e2e add update deploy run version analytics cache completion config extract-i18n"),
    aliases: { s: "serve", b: "build", t: "test", g: "generate", n: "new", e: "e2e", v: "version" },
  },
  expo: {
    names: words("start run:ios run:android prebuild install export lint customize login logout whoami config register upgrade doctor"),
  },
  "react-native": { names: words("start run-ios run-android bundle doctor info config init upgrade log-ios log-android build-android build-ios") },
  next: { names: words("dev build start lint info telemetry experimental-test typegen") },
  nuxt: { names: words("dev build generate preview analyze typecheck prepare init add module upgrade info cleanup devtools test") },
  nuxi: { names: words("dev build generate preview analyze typecheck prepare init add module upgrade info cleanup devtools test") },
  astro: { names: words("dev build preview check sync add docs info telemetry preferences create-key") },
  vite: { names: words("dev serve build preview optimize") },
  xcrun: {
    names: words("simctl xcodebuild xctrace altool notarytool stapler swift swiftc clang devicectl agvtool lipo codesign_allocate"),
    verbs: {
      simctl: words("list boot shutdown create delete erase install uninstall launch terminate io openurl spawn status_bar push addmedia"),
      notarytool: words("submit info log history wait store-credentials"),
      devicectl: words("list device manage"),
    },
  },
  "wasm-pack": { names: words("build test pack publish new login") },
  tauri: { names: words("dev build init info icon signer completions migrate plugin permission capability add remove android ios bundle") },
  wails: { names: words("dev build init doctor generate update version") },
  prisma: {
    names: words("generate migrate db studio format validate init introspect version debug"),
    verbs: { migrate: words("dev deploy reset status resolve diff"), db: words("push pull seed execute") },
  },
  "drizzle-kit": { names: words("generate migrate push pull studio check up drop introspect export") },
  buf: { names: words("generate lint format breaking build dep push registry curl config convert export ls-files beta mod") },
  sqlc: { names: words("generate compile vet verify init diff push") },
  hugo: { names: words("server serve new build deploy mod gen config env version list import convert") },
  mkdocs: { names: words("serve build gh-deploy new get-deps") },
  docusaurus: { names: words("start build serve deploy swizzle clear write-translations write-heading-ids") },
  storybook: { names: words("dev build init add remove upgrade migrate doctor info automigrate") },
  earthly: { names: words("ls doc account org secret project satellite prune bootstrap config") },
  mage: { names: [], scripts: true },
  tox: { names: words("run r run-parallel p list l devenv d config c quickstart exec e legacy le depends de") },

  // Tests and linters with subcommands.
  vitest: { names: words("run watch dev bench related list init") },
  playwright: {
    names: words("test install install-deps show-report show-trace codegen open screenshot pdf merge-reports clear-cache uninstall init-agents"),
  },
  cypress: { names: words("run open install verify version cache info") },
  ruff: { names: words("check format rule config linter clean server analyze version help") },
  biome: { names: words("check lint format ci init migrate rage search start stop lsp-proxy clean explain version") },
  "golangci-lint": { names: words("run linters config cache completion fmt formatters migrate version help") },
  "pre-commit": { names: words("run install uninstall autoupdate clean gc install-hooks migrate-config sample-config try-repo validate-config validate-manifest") },
  semgrep: { names: words("scan ci login logout lsp publish install-semgrep-pro show test validate") },
  trivy: { names: words("fs filesystem image config repo repository k8s sbom rootfs vm server plugin module clean convert version") },
  gitleaks: { names: words("detect protect git dir stdin version") },
  cspell: { names: words("lint trace check suggestions link dictionaries init") },
  husky: { names: words("init install add set uninstall") },

  // Cloud, containers and infrastructure.
  docker: DOCKER_LIKE,
  podman: {
    names: [...DOCKER_LIKE.names, ...words("machine pod kube play generate healthcheck secret unshare farm quadlet")],
    verbs: {
      ...DOCKER_LIKE.verbs,
      machine: words("init start stop list ls rm ssh inspect set reset os cp info"),
      pod: words("create ls list ps rm start stop restart inspect logs kill top stats prune"),
      kube: words("play down generate apply"),
    },
  },
  nerdctl: DOCKER_LIKE,
  "docker-compose": { names: COMPOSE_VERBS },
  colima: { names: words("start stop restart delete status list ls ssh ssh-config kubernetes nerdctl prune template update version") },
  lima: { names: words("start stop shell list ls delete create edit copy info") },
  limactl: { names: words("start stop shell list ls delete create edit copy info") },
  buildah: { names: words("from bud build run commit push pull images containers rm rmi config copy add inspect mount umount tag login logout manifest") },
  skopeo: { names: words("copy inspect delete list-tags login logout sync manifest-digest standalone-sign standalone-verify") },
  kubectl: {
    names: words(`
      get describe apply delete logs exec create edit patch replace rollout scale autoscale port-forward proxy
      config top run expose label annotate cp wait diff explain version cluster-info auth set cordon uncordon
      drain taint debug kustomize attach api-resources api-versions events certificate plugin help completion
    `),
    verbs: {
      rollout: words("status restart undo history pause resume"),
      config: words(`
        view current-context get-contexts use-context set-context get-clusters set-cluster set-credentials
        delete-context delete-cluster delete-user rename-context set unset get-users
      `),
      auth: words("can-i whoami reconcile"),
      top: words("pod pods node nodes"),
      certificate: words("approve deny"),
      set: words("image env resources selector serviceaccount subject"),
    },
  },
  k9s: { names: words("info version help completion") },
  kind: {
    names: words("create delete get load export build version"),
    verbs: {
      create: words("cluster"),
      delete: words("cluster clusters"),
      get: words("clusters nodes kubeconfig"),
      load: words("docker-image image-archive"),
      export: words("logs kubeconfig"),
    },
  },
  minikube: { names: words("start stop delete status dashboard service tunnel addons ip ssh docker-env image kubectl logs mount node profile config update-check version pause unpause cache") },
  k3d: {
    names: words("cluster node image registry kubeconfig config version help"),
    verbs: {
      cluster: words("create delete list start stop edit"),
      node: words("create delete list start stop edit"),
      image: words("import"),
      registry: words("create delete list"),
      kubeconfig: words("get merge"),
    },
  },
  helm: {
    names: words(`
      install upgrade uninstall list template repo dependency lint package pull push status rollback show
      search get history create test version plugin env registry verify help completion
    `),
    verbs: {
      repo: words("add list update remove index"),
      dependency: words("build list update"),
      show: words("all chart readme values crds"),
      get: words("all hooks manifest notes values metadata"),
      search: words("hub repo"),
      plugin: words("install list uninstall update"),
      registry: words("login logout"),
    },
  },
  helmfile: { names: words("apply sync diff template lint destroy deps repos status list fetch init write-values build test cache") },
  kustomize: { names: words("build create edit fn cfg localize version") },
  skaffold: { names: words("dev run build deploy delete render test debug diagnose init fix inspect apply verify config version") },
  tilt: { names: words("up down ci trigger logs get describe dump args disable enable wait version doctor alpha") },
  argocd: {
    names: words("app login logout account cluster context proj repo repocreds cert gpg admin version relogin"),
    verbs: { app: words("list get sync create delete diff history rollback set wait logs manifests resources terminate-op") },
  },
  istioctl: { names: words("install uninstall analyze proxy-status proxy-config dashboard kube-inject manifest verify-install upgrade version x tag") },
  terraform: TERRAFORM,
  tofu: TERRAFORM,
  terragrunt: { names: [...TERRAFORM.names, ...words("run-all run hclfmt graph-dependencies render-json output-module-groups validate-inputs find list stack catalog scaffold")] },
  pulumi: {
    names: words(`
      up preview destroy refresh stack config new login logout whoami import cancel logs plugin policy watch
      about console convert env install org package schema state template version help
    `),
    verbs: {
      stack: words("init select ls rm output export import history tag graph rename change-secrets-provider unselect"),
      config: words("set get rm cp env refresh set-all rm-all"),
      state: words("delete unprotect protect rename edit move repair upgrade"),
    },
  },
  packer: { names: words("build init validate fmt inspect console plugins hcl2_upgrade version") },
  vagrant: { names: words("up halt destroy ssh status provision reload suspend resume init box global-status package plugin snapshot port validate version ssh-config") },
  nomad: {
    names: words("job node alloc status run plan stop logs exec agent server namespace deployment eval system var acl operator version ui"),
    verbs: { job: words("run plan stop status inspect history revert dispatch validate scale restart allocs deployments") },
  },
  consul: { names: words("agent members kv catalog services connect acl intention join leave reload info monitor operator snapshot validate version") },
  vault: {
    names: words("read write delete list login logout status token secrets auth policy kv operator server agent audit lease unwrap print path-help version plugin namespace pki ssh transit"),
    verbs: { kv: words("get put delete list patch destroy undelete metadata rollback enable-versioning") },
  },
  aws: AWS,
  awslocal: AWS,
  // More AWS CLIs.
  eb: {
    names: words(`
      init create deploy status health events logs open config console terminate list use setenv printenv
      scale ssh labs platform swap appversion restore abort upgrade codesource tags local migrate
    `),
  },
  "ecs-cli": { names: words("up down scale ps push pull images logs configure compose local check-attributes registry-creds attributechecker") },
  rain: { names: words("deploy rm ls cat diff fmt build tree watch pkg merge info logs console stackset forecast bootstrap module") },
  cfn: { names: words("init generate submit test validate build build-image") },
  "cfn-guard": { names: words("validate test parse-tree rulegen migrate") },
  chalice: { names: words("new-project deploy delete local logs url package generate-pipeline invoke gen-policy generate-models dev") },
  "aws-vault": { names: words("exec login list ls add remove rm rotate clear export proxy") },
  saml2aws: { names: words("login exec console configure list-roles script") },
  "aws-sso-util": { names: words("configure login logout run-as roles credential-process check admin") },
  granted: { names: words("sso credentials settings browser console registry experimental cache auth doctor uninstall") },
  q: {
    names: words("chat doctor login logout whoami settings update translate inline integrations mcp debug init profile theme issue dashboard setup user agent"),
  },
  "kiro-cli": { names: words("chat doctor login logout whoami settings update translate inline integrations mcp agent init setup") },
  localstack: { names: words("start stop restart status logs wait config update ssh extensions auth pod state license") },
  cdklocal: { names: words("synth deploy diff destroy bootstrap list ls init watch") },
  samlocal: { names: words("build deploy local init validate package delete logs sync") },
  "aws-iam-authenticator": { names: words("token verify server init add version") },
  s5cmd: { names: words("ls cp mv rm sync cat select du run pipe head mb rb presign sign version") },
  awslogs: { names: words("get groups streams") },
  "aws-nuke": { names: words("run resource-types account-details validate version") },
  cdk8s: { names: words("init synth import") },
  sam: { names: words("build deploy local init validate package delete logs sync list publish remote pipeline traces") },
  cdk: { names: words("synth deploy diff destroy bootstrap list ls init watch doctor context docs import migrate gc acknowledge notices rollback drift refactor") },
  eksctl: {
    names: words("create get delete upgrade scale utils drain set unset enable anywhere info version"),
    verbs: { create: words("cluster nodegroup iamserviceaccount addon fargateprofile"), get: words("cluster clusters nodegroup nodegroups iamserviceaccount addon") },
  },
  gcloud: {
    names: words(`
      auth config compute container run functions projects iam storage sql app builds artifacts secrets
      logging pubsub components services deploy kms dns scheduler firestore alpha beta info init version
      organizations billing ai ml dataflow dataproc bigtable spanner redis memcache source workflows tasks
      endpoints api-gateway certificate-manager filestore monitoring network-management recommender
    `),
    verbs: {
      auth: words("login list revoke application-default print-access-token print-identity-token configure-docker activate-service-account"),
      config: words("set get list unset configurations"),
      run: words("deploy services jobs revisions domain-mappings regions"),
      components: words("install update list remove repositories"),
      projects: words("list describe create delete add-iam-policy-binding get-iam-policy"),
      compute: words("instances ssh scp disks images networks firewall-rules addresses zones regions machine-types"),
      container: words("clusters images node-pools"),
      functions: words("deploy list describe delete logs call"),
      storage: words("ls cp mv rm cat buckets objects rsync"),
      builds: words("submit list describe log cancel triggers"),
      artifacts: words("repositories docker packages"),
      secrets: words("create list describe delete versions"),
      logging: words("read logs sinks"),
      pubsub: words("topics subscriptions"),
      services: words("enable disable list"),
      sql: words("instances databases users connect backups"),
    },
  },
  gsutil: { names: words("ls cp mv rm cat mb rb rsync du stat iam acl defacl setmeta signurl version") },
  bq: { names: words("query ls show mk rm head load extract cp update insert init shell version") },
  az: {
    names: words(`
      login logout account group vm webapp functionapp aks acr storage keyvault ad role deployment resource
      monitor network sql cosmosdb containerapp extension config version upgrade devops repos pipelines boards
      appservice cognitiveservices cache servicebus eventhubs apim staticwebapp bicep postgres mysql identity
      policy lock tag provider feature
    `),
    verbs: {
      account: words("show set list clear get-access-token"),
      aks: words("get-credentials list show create delete scale upgrade start stop nodepool"),
      acr: words("login build list show create delete repository"),
      group: words("list show create delete exists"),
      webapp: words("list show create delete deploy up restart log config"),
      functionapp: words("list show create delete deploy restart config"),
      deployment: words("group sub create show list"),
      keyvault: words("list show create delete secret key certificate"),
      storage: words("account blob container share queue table"),
      containerapp: words("list show create update delete up logs revision"),
      bicep: words("build install upgrade version decompile"),
      ad: words("sp app user group signed-in-user"),
      role: words("assignment definition"),
    },
  },
  azd: { names: words("up down deploy provision init auth env show config package restore monitor pipeline template version hooks") },
  func: { names: words("start new init azure extensions templates settings host kubernetes") },
  doctl: {
    names: words("account apps auth balance billing-history compute databases invoice kubernetes monitoring projects registry serverless vpcs 1-click"),
    verbs: { apps: words("create list get update delete logs create-deployment list-deployments spec"), kubernetes: words("cluster options 1-click") },
  },
  flyctl: {
    names: words(`
      deploy launch status logs ssh apps machine machines secrets scale volumes postgres redis certs config
      auth ips regions releases restart open console dashboard doctor proxy tokens orgs image platform
      wireguard extensions mpg version
    `),
    verbs: {
      apps: words("create list destroy restart open move"),
      secrets: words("set list unset import deploy"),
      scale: words("count vm memory show"),
      machine: words("list run start stop restart destroy status update clone exec"),
      ssh: words("console sftp issue"),
      auth: words("login logout whoami token signup docker"),
    },
  },
  fly: {
    names: words(`
      deploy launch status logs ssh apps machine machines secrets scale volumes postgres redis certs config
      auth ips regions releases restart open console dashboard doctor proxy tokens orgs image platform
      wireguard extensions mpg version
    `),
  },
  vercel: {
    names: words(`
      deploy dev build env pull link login logout whoami ls list inspect logs domains dns certs alias
      promote rollback redeploy remove rm project projects secrets teams switch init git integration bisect
      open help
    `),
    verbs: { env: words("ls add rm pull"), domains: words("ls add rm inspect move verify"), project: words("ls add rm inspect") },
  },
  netlify: {
    names: words("deploy dev build init link unlink login logout status open sites env functions api watch serve blobs logs recipes switch completion"),
    verbs: { env: words("list get set unset import clone"), functions: words("list create build invoke serve") },
  },
  wrangler: {
    names: words(`
      dev deploy publish init login logout whoami tail secret kv r2 d1 pages queues versions deployments
      rollback types delete vectorize hyperdrive workflows ai containers dispatch-namespace cert mtls-certificate
      pipelines check setup
    `),
    verbs: {
      secret: words("put delete list bulk"),
      kv: words("namespace key bulk"),
      r2: words("bucket object"),
      d1: words("create list info delete execute export migrations time-travel"),
      pages: words("dev deploy project deployment download functions secret"),
      queues: words("create delete list info consumer"),
      versions: words("list view upload deploy secret"),
    },
  },
  heroku: {
    names: words(`
      apps create destroy logs ps run config releases rollback addons domains certs pipelines login logout
      auth git local open restart scale maintenance pg redis access buildpacks container features labs
      plugins regions stack status teams webhooks whoami
    `),
    verbs: { config: words("set get unset"), ps: words("scale restart stop exec type"), pg: words("info psql backups reset pull push credentials") },
  },
  railway: { names: words("up deploy link init login logout status logs run shell variables service environment domain open whoami list unlink add connect volume redeploy down") },
  render: {
    names: words(`
      login logout whoami workspace workspaces services deploys jobs logs psql pgcli ssh restart blueprints
      environments projects postgres keyvalues kv-cli objects sandboxes sandbox-groups shared-filesystems
      workflows tasks runs versions flows signals skills instances builds ea docs
    `),
    verbs: {
      workspace: words("set current"),
      services: words("list create update delete"),
      deploys: words("list create cancel"),
      jobs: words("list create cancel"),
      postgres: words("create delete get list update suspend resume"),
      keyvalues: words("create delete get list update suspend resume"),
      objects: words("get put list delete"),
      blueprints: words("validate list create update approve plan"),
      sandboxes: words("create copy exec list stop suspend ports snapshots"),
      workflows: words("list create init start cancel"),
      skills: words("install list remove update"),
    },
  },
  firebase: {
    names: words(`
      deploy serve emulators init login logout projects use hosting functions firestore database auth apps
      open target ext remoteconfig crashlytics appdistribution experiments dataconnect apphosting
    `),
    verbs: {
      emulators: words("start exec export"),
      projects: words("list create addfirebase"),
      hosting: words("channel clone disable sites"),
      functions: words("log list delete shell config secrets"),
    },
  },
  supabase: {
    names: words(`
      start stop status init link login logout db migration functions gen secrets projects orgs branches
      inspect storage seed services test domains vanity-subdomains network-bans ssl-enforcement sso postgres-config
      bootstrap backups config encryption snippets unlink
    `),
    verbs: {
      db: words("diff dump lint pull push reset start"),
      migration: words("list new repair squash up fetch down"),
      functions: words("new serve deploy delete list download"),
      gen: words("types keys signing-key"),
    },
  },
  amplify: { names: words("init push pull publish status add remove update configure env console mock codegen delete") },
  serverless: { names: words("deploy remove info invoke logs package print offline dev login logout create install plugin config metrics rollback") },
  sls: { names: words("deploy remove info invoke logs package print offline dev login logout create install plugin config metrics rollback") },
  stripe: {
    names: words(`
      listen trigger login logout logs events customers charges payment_intents subscriptions products prices
      invoices samples fixtures config open status completion resources get post delete version serve
      plugin feedback
    `),
  },
  "sentry-cli": {
    names: words("releases sourcemaps debug-files upload-dif upload-proguard deploys issues events projects organizations repos info login send-event send-envelope monitors bash-hook react-native files build"),
    verbs: {
      releases: words("new finalize list info delete propose-version set-commits deploys files archive restore"),
      sourcemaps: words("upload inject resolve explain"),
      "debug-files": words("upload check find print-sources bundle-sources bundle-jvm"),
      monitors: words("list run"),
      issues: words("list resolve mute unresolve"),
    },
  },
  op: {
    names: words("signin signout whoami item vault read inject run account user group document connect events-api plugin service-account completion update"),
    verbs: { item: words("get list create edit delete share move template"), vault: words("list get create edit delete") },
  },
  doppler: { names: words("run secrets setup login logout configure configs environments projects me activity import open update") },
  sops: { names: words("encrypt decrypt edit publish keyservice updatekeys rotate set unset groups filestatus exec-env exec-file") },
  ngrok: { names: words("http tcp tls start config service update version diagnose api credits") },
  cloudflared: {
    names: words("tunnel access service update version login"),
    verbs: { tunnel: words("create run list delete route info login cleanup token") },
  },
  tailscale: { names: words("up down status ping ip netcheck ssh serve funnel cert login logout switch set file lock whois exit-node version bugreport configure dns") },
  openssl: {
    names: words(`
      req x509 s_client s_server genrsa genpkey rsa pkey ec ecparam rand enc dgst verify pkcs12 pkcs7 cms
      crl ca passwd version speed list ciphers base64 sha256 md5 prime asn1parse smime
    `),
  },

  // System.
  systemctl: {
    names: words(`
      start stop restart reload status enable disable is-active is-enabled is-failed list-units list-unit-files
      list-timers daemon-reload cat show edit mask unmask reset-failed kill isolate poweroff reboot suspend
    `),
  },
  launchctl: { names: words("load unload start stop list bootstrap bootout enable disable kickstart print setenv getenv remove submit blame") },
  defaults: { names: words("read write delete domains find export import read-type rename") },
  diskutil: { names: words("list info mount unmount unmountDisk eject apfs erasedisk eraseVolume partitionDisk repairVolume verifyVolume") },
  hdiutil: { names: words("attach detach create convert info verify mount unmount imageinfo compact resize") },
  security: {
    names: words(`
      find-generic-password find-internet-password find-certificate find-identity add-generic-password
      add-internet-password delete-generic-password delete-internet-password list-keychains unlock-keychain
      lock-keychain create-keychain delete-keychain import export cms verify-cert dump-keychain
      default-keychain login-keychain set-key-partition-list authorizationdb
    `),
  },
  tmux: {
    names: words(`
      new-session new attach-session attach a kill-session kill-server list-sessions ls send-keys send
      capture-pane split-window new-window select-window select-pane list-windows list-panes rename-session
      rename-window has-session display-message source-file set-option show-options detach-client wait-for
    `),
    aliases: { new: "new-session", attach: "attach-session", a: "attach-session", ls: "list-sessions", send: "send-keys" },
  },
  zellij: { names: words("attach list-sessions ls kill-session kill-all-sessions delete-session run action setup options edit") },

  // Agents.
  bb: {
    names: words(`
      status guide thread project settings provider machine server access updates terminal environment file
      theme plugin marketplace skill diagnostics voice browser prompt-history workflows help
    `),
    verbs: {
      thread: words(`
        list show get log messages output wait spawn create fork tell message retry stop compact clear archive
        unarchive pin unpin delete search history read unread queue update open
      `),
      plugin: words(`
        list search source install outdated update new build dev reload enable disable config logs remove
        uninstall run publish types migrate prune
      `),
      project: words("list show create update delete"),
      skill: words("list show edit install remove"),
      workflows: words("run status history list cancel"),
      voice: words("transcribe"),
    },
  },
  claude: {
    names: words(`
      agents attach auth auto-mode doctor gateway import install logs mcp plugin prompt purge respawn rm
      setup-token ultrareview update config
    `),
    verbs: {
      mcp: words("add add-json add-from-claude-desktop list get remove serve reset-project-choices"),
      plugin: words("install uninstall list enable disable marketplace validate update"),
      auth: words("login logout status"),
    },
  },
  codex: {
    names: words(`
      exec review login logout mcp mcp-server app app-server exec-server completion sandbox debug apply resume
      fork cloud features agents archive unarchive delete doctor plugin queue remote-control update help
    `),
    aliases: { e: "exec" },
    verbs: { mcp: words("list get add remove login logout"), cloud: words("exec status list apply diff") },
  },
  gemini: { names: words("mcp extensions") },
  // Qwen Code is a fork of Gemini CLI.
  qwen: { names: words("mcp extensions") },
  mmx: {
    names: words("text image video speech vision search quota auth config agent update"),
    verbs: {
      text: words("chat"),
      image: words("generate"),
      video: words("generate task download"),
      speech: words("synthesize transcribe recognize voices"),
      vision: words("describe photo"),
      auth: words("login logout status refresh"),
      config: words("set get"),
      agent: words("setup"),
    },
  },
  kimi: {
    names: words(`
      acp app doctor export fork import-sessions install-app install-desktop login migrate provider rc server
      session upgrade vis web
    `),
    verbs: {
      provider: words("add catalog list remove"),
      server: words("kill rotate-token"),
      doctor: words("config tui"),
      web: words("ensure-daemon"),
    },
  },
  // DeepSeek's `dsh` takes a profile name first; only its built-in profiles are listed.
  dsh: { names: words("plugin tui headless"), verbs: { plugin: words("add") } },
  "trae-cli": { names: words("run interactive show-config tools") },
  zcode: {
    names: words(`
      tui login logout app-server agent-server plugins plugin hooks skills agent task session server serve
      node protocol status restart stop update uninstall lite
    `),
    verbs: { hooks: words("trust list inspect"), plugins: words("list inspect marketplace") },
  },
  mcode: {
    names: words("exec login logout mcp plugin provider acp app app-server update init ppt"),
    verbs: {
      exec: words("review"),
      mcp: words("login logout"),
      plugin: words("list enable disable add marketplace"),
      provider: words("list add remove test"),
    },
  },
  agy: {
    names: words("acp agent agents changelog conversations help install mcp mic-serve models plugin plugins remote-control update"),
  },
  "cursor-agent": {
    names: words("agent create-chat help install-shell-integration login logout ls mcp prompt resume status uninstall-shell-integration update"),
  },
  grok: {
    names: words(`
      agent clone completions dashboard doctor du export help inspect leader login logout mcp memory models
      plugin sessions setup trace update version worker worktree wrap
    `),
  },
  // GitHub's Copilot CLI and AWS Copilot share the name.
  copilot: {
    names: words(`
      completion config environment help init logging login mcp monitoring permissions plugin providers update
      version app env svc job pipeline deploy run task storage secret docs
    `),
    verbs: {
      app: words("init ls show delete deploy upgrade"),
      env: words("init ls show deploy delete package override upgrade"),
      svc: words("init ls show status deploy delete logs exec package override pause resume"),
      job: words("init ls run deploy delete logs package override"),
      pipeline: words("init ls show status deploy delete override"),
      task: words("run exec delete"),
      storage: words("init"),
      secret: words("init"),
    },
  },
  droid: { names: words("computer daemon exec mcp plugin update") },
  opencode: {
    names: words("run serve web auth models agent upgrade uninstall mcp github stats export import acp debug session pr attach"),
    verbs: { auth: words("login logout list ls"), mcp: words("add list ls auth logout"), agent: words("create list") },
  },
  goose: { names: words("session run configure info mcp update project projects recipe web bench schedule acp") },
  ollama: { names: words("run pull push list ls ps serve show rm cp create stop signin signout help launch") },
  llm: { names: words("prompt chat keys logs models templates aliases plugins install uninstall embed embed-multi similar collections openai tools schemas fragments") },
  sentry: {
    names: words(`
      agent-conversation alert api attribute auth build cli code-mappings dart-symbol-map dashboard
      debug-files docs dsn event explore feedback help info init integration issue local log mcp monitor org
      platform proguard project react-native release replay repo schema snapshots sourcemap span status team
      token trace trial wasm-split
    `),
    verbs: {
      issue: words("archive events explain link list merge plan resolve tags unlink unresolve view"),
      trace: words("list logs view"),
      log: words("list view"),
      auth: words("bootstrap list login logout refresh status switch token whoami"),
      project: words("create delete list view"),
      release: words("archive create delete deploy deploys finalize list propose-version restore set-commits view"),
    },
  },

  // Vendor CLIs.
  circleci: {
    names: words(`
      config local orb context project pipeline run setup update version diagnostic open follow policy
      namespace completion info runner telemetry trigger help
    `),
    verbs: {
      config: words("validate process pack generate"),
      orb: words("validate publish create list info source pack init diff"),
      context: words("create list show delete store-secret remove-secret"),
      local: words("execute"),
      pipeline: words("create list run"),
    },
  },
  bk: {
    names: words("build pipeline job agent artifacts cluster configure init use api auth package secret whoami version help"),
    verbs: {
      build: words("new view list cancel rebuild watch download"),
      pipeline: words("create view list validate"),
      job: words("retry unblock log cancel"),
    },
  },
  act: {
    names: words(`
      push pull_request pull_request_target workflow_dispatch workflow_call schedule release issues
      issue_comment merge_group create delete
    `),
  },
  gt: {
    names: words(`
      create modify submit sync restack checkout log up down top bottom track untrack rename delete fold split
      squash absorb move reorder get init auth continue abort undo info parent children trunk merge pr dash
      config unlink freeze unfreeze pop revert ls ll help
    `),
    aliases: { c: "create", m: "modify", s: "submit", ss: "submit", co: "checkout", u: "up", d: "down", l: "log" },
  },
  jira: {
    names: words("issue epic sprint board project release open me serverinfo init completion version help"),
    verbs: {
      issue: words("list create view edit assign move link unlink comment clone delete watch worklog"),
      epic: words("list create add remove"),
      sprint: words("list add close"),
    },
  },
  snyk: {
    names: words("test monitor code container iac auth config ignore sbom log4shell policy version help"),
    verbs: { code: words("test"), container: words("test monitor sbom"), iac: words("test describe capture") },
  },
  "datadog-ci": {
    names: words(`
      synthetics junit sarif sbom sourcemaps dsyms flutter-symbols git-metadata lambda stepfunctions cloud-run
      tag trace metric deployment dora coverage measure gate react-native elf-symbols pe-symbols unity-symbols
      plugin version
    `),
    verbs: {
      synthetics: words("run-tests upload-application deploy-tests import-tests"),
      junit: words("upload"),
      sourcemaps: words("upload"),
      lambda: words("instrument uninstrument flare"),
    },
  },
  neonctl: {
    names: words("projects branches databases roles operations connection-string cs auth me orgs ip-allow set-context vpc init help"),
    verbs: { projects: words("list create update delete get"), branches: words("list create reset restore rename set-default delete get schema-diff") },
  },
  turso: {
    names: words("db auth org group plan dev update config contact quickstart relax help"),
    verbs: { db: words("create list show destroy shell tokens inspect replicate locations import export") },
  },
  pscale: {
    names: words(`
      database branch deploy-request connect shell auth org password backup service-token region size signup
      ping api audit-log dump restore-dump keyspace workflow webhook
    `),
    verbs: { branch: words("create list show delete diff schema promote demote switch"), "deploy-request": words("create list show deploy diff close revert apply edit review") },
  },
  shopify: {
    names: words("app theme hydrogen auth config help upgrade version search webhook commands plugins"),
    verbs: {
      app: words("dev deploy build generate info init env function logs release versions config"),
      theme: words(`
        dev push pull list check init package publish share delete info open console profile rename duplicate
        language-server metafields
      `),
      hydrogen: words("dev build deploy preview init check codegen link env setup generate list login logout upgrade debug"),
    },
  },
  cf: CF,
  cloudflare: CF,
  resend: {
    names: words(`
      login logout whoami auth emails broadcasts automations events templates contacts contact-properties
      segments topics domains logs usage suppressions inboxes api-keys webhooks oauth-grants doctor
      feedback open docs update commands completion careers help
    `),
    verbs: {
      emails: words("list send get batch cancel update share metrics attachments attachment receiving"),
      broadcasts: words("create open send get list recipients update cancel duplicate delete clicked-links"),
      automations: words("create get list update delete duplicate stop open runs"),
      events: words("create get list update delete open send"),
      templates: words("create get open list update delete publish duplicate"),
      contacts: words("create get list update delete segments add-segment remove-segment topics update-topics imports"),
      "contact-properties": words("create get list update delete"),
      segments: words("contacts create get list update delete"),
      topics: words("create get list update delete"),
      domains: words("create verify get list update delete claim forge"),
      logs: words("get list open"),
      suppressions: words("list add get delete batch"),
      inboxes: words("create get list threads labels drafts agent update delete"),
      "api-keys": words("create list update delete"),
      webhooks: words("create get events listen list update rotate-signing-secret delete"),
      "oauth-grants": words("list revoke"),
      auth: words("login logout list switch rename remove"),
    },
  },
  twilio: { names: words("api login profiles plugins phone-numbers serverless flex autocomplete config debugger email feedback infra rtc watch help") },

  // Linux and macOS system tools with subcommands.
  ip: {
    names: words("address addr link route neighbour neigh rule netns maddress tunnel tuntap monitor xfrm ntable mroute vrf"),
    aliases: { a: "address", addr: "address", l: "link", r: "route", n: "neighbour", neigh: "neighbour", ro: "route" },
  },
  nmcli: { names: words("general networking radio connection device agent monitor"), aliases: { c: "connection", con: "connection", d: "device", dev: "device", g: "general", r: "radio" } },
  ufw: { names: words("enable disable reload default logging reset status show allow deny reject limit delete insert route app version") },
  hostnamectl: { names: words("status hostname icon-name chassis deployment location set-hostname") },
  timedatectl: { names: words("status show set-time set-timezone list-timezones set-local-rtc set-ntp timesync-status") },
  loginctl: { names: words("list-sessions session-status show-session activate lock-session unlock-session terminate-session list-users user-status enable-linger disable-linger") },
  resolvectl: { names: words("query service openpgp tlsa status statistics reset-statistics flush-caches reset-server-features dns domain") },
  udevadm: { names: words("info trigger settle control monitor test test-builtin verify wait lock") },
  busctl: { names: words("list status monitor capture tree introspect call get-property set-property emit") },
};
