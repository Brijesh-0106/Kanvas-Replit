import { AutoScalingClient, DescribeAutoScalingInstancesCommand, SetDesiredCapacityCommand, TerminateInstanceInAutoScalingGroupCommand } from "@aws-sdk/client-auto-scaling";
import { DescribeInstancesCommand, EC2Client } from "@aws-sdk/client-ec2";
import { Redis } from 'ioredis';

import cookieParser from "cookie-parser";
import cors from "cors";
import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import { OAuth2Client } from 'google-auth-library';
import jwt from 'jsonwebtoken';
import morgan from 'morgan';
import { machine } from "node:os";
import { PrismaClient } from "./generated/prisma/client.js";
import githubAuth, { getGithubToken, getUserId } from "./githubAuth.js";
import { generateResult } from "./services/ai.service.js";
import { indexChangedFiles, mergeFileTrees } from "./services/file.service.js";
import * as projectService from "./services/project.service.js";
import { findRelevantFiles } from "./services/similarity.service.js";
const prisma = new PrismaClient()
export const redis = new Redis({
    host: 'redis',  // container name, not localhost
    port: 6379
})
// export const redis = new Redis()
const app = express();

declare global {
    namespace Express {
        interface Request {
            userId?: string;
        }
    }
}


// AUTH Middleware
const middleAuth = async (req: Request, res: Response, next: NextFunction) => {
    try {
        let token = req.header('Token') as string;
        if (!token) {
            res.status(403).json({ error: "Authentication token required" })
            return;
        }
        const payload = await jwt.verify(token, process.env.SECRET_KEY as string)
        if (payload) {
            const blackListed = await redis.get(`blackList:${token}`)
            if (blackListed) {
                return res.status(401).send('Token has expired');
            }
            let temp = payload as { id: string }
            req.userId = temp.id
            next()
        } else {
            if (payload === 'TokenExpiredError') {
                return res.status(401).send('Token has expired');
            }
            return res.status(403).send('Invalid token');
        }
    } catch (error) {
        if (error instanceof jwt.JsonWebTokenError) {
            res.status(401).json({ error: "Invalid token" });
        } else if (error instanceof jwt.TokenExpiredError) {
            res.status(401).json({ error: "Token expired" });
        } else {
            res.status(500).json({ error: "Authentication failed" });
        }
    }
}
// ----------------------------------------- 

// app.use(cors());
app.use(cors({ origin: ['http://localhost:5174', 'https://kanvas.advertises.co.in'], credentials: true }));
app.use(express.json());
app.use(morgan('dev'))
app.use(cookieParser())
app.use(githubAuth);

// --------------------------------------------OAUTH2 CONFIG
const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
interface GoogleTokenPayload {
    email?: string;
    name?: string;
    picture?: string;
    sub?: string;
}

type machine = {
    isUsed: boolean,
    assignedAt?: Date | undefined,
    ip: string,
    instanceId: string,
    publicDnsName: string,
    projectId?: string
    projectType?: string
    projectName?: string
    lastHeartBeat?: number
    userId?: string
}


const autoScalingClient = new AutoScalingClient({
    region: "us-east-1", credentials: {
        accessKeyId: process.env.ACC_KEY_ID as string ?? "",
        secretAccessKey: process.env.SECRET_ACC_KEY as string ?? ""
    }
});
const ec2Client = new EC2Client({
    region: "us-east-1", credentials: {
        accessKeyId: process.env.ACC_KEY_ID as string ?? "",
        secretAccessKey: process.env.SECRET_ACC_KEY as string ?? ""
    }
});

export function increaseDesiredCapacity(num: number) {
    const setDesiredCapCommand = new SetDesiredCapacityCommand({
        AutoScalingGroupName: process.env.AUTO_SCALING_GROUP_NAME as string ?? "",
        DesiredCapacity: num
    })
    autoScalingClient.send(setDesiredCapCommand)
}

const refreshedInstances = async () => {
    const describecommand = new DescribeAutoScalingInstancesCommand();
    const data = await autoScalingClient.send(describecommand)
    const vsCodeInstances = data.AutoScalingInstances?.filter((instance) => instance.AutoScalingGroupName == process.env.AUTO_SCALING_GROUP_NAME)
    const instanceIds = vsCodeInstances?.map((instance) => instance.InstanceId)
    const descInstCmd = new DescribeInstancesCommand({
        InstanceIds: instanceIds as unknown as string[]
    })
    const instanceData = await ec2Client.send(descInstCmd)
    // ****************** AI HELPED *************************
    // SUPPOSE HEALTH CHECK FAILED OF INSTANCE SO INSTANCE TERMINATED ITSELF 
    // => SO NEED TO REMOVE IT FROM ALL_MACHINES
    const activeInstanceIds = instanceData.Reservations?.map(
        (r) => r.Instances![0]?.InstanceId!
    ) ?? []
    const ALL_INSTANCES = await redis.smembers('ALL_INSTANCES')

    for (const instanceId of ALL_INSTANCES) {
        if (!activeInstanceIds.includes(instanceId)) {
            await redis.del(`ALL_MACHINES:${instanceId!}`)
            await redis.srem(`ALL_INSTANCES`, instanceId!)
        }
    }
    // ****************** END *************************
    for (const reservation of instanceData.Reservations ?? []) {
        const instance = reservation.Instances?.[0];
        if (!instance || !instance.InstanceId) continue;

        if (instance.State?.Name === 'pending') {
            continue;
        }

        const exist = await redis.sadd('ALL_INSTANCES', instance.InstanceId)
        if (exist == 1) {
            await redis.set(`machine-${instance.InstanceId}`, instance.PublicDnsName!)
            await redis.hset(`ALL_MACHINES:${instance.InstanceId}`, {
                isUsed: false,
                publicDnsName: instance.PublicDnsName ?? "",
                instanceId: instance.InstanceId,
                ip: instance.PrivateIpAddress ?? "",
            })
        }
    }
}
refreshedInstances()


setInterval(async () => {
    await refreshedInstances()
}, 45000);



setInterval(async () => {
    const ALL_INSTANCES = await redis.smembers('ALL_INSTANCES')
    for (const instanceId of ALL_INSTANCES) {
        const machine = await redis.hgetall(`ALL_MACHINES:${instanceId}`)
        // console.log(machine, "check")
        if (Object.keys(machine).length === 0)
            continue;
        // console.log(machine, "time check")
        const isUsed = machine.isUsed === "true";
        if (!isUsed) continue;
        if (machine.lastHeartBeat === undefined) continue;
        const lastPingTime: number = Date.now() - Number(machine!.lastHeartBeat)
        if (lastPingTime > Number(process.env.GRACE_PERIOD ?? 0)) {
            console.log("\n\n")
            console.log("**************** DEAD MACHINE INTERVAL **************")
            const proj = await prisma.project.findFirst({
                where: {
                    instanceId
                }
            })
            if (proj) {
                if (proj.id) {
                    await prisma.project.update({
                        where: {
                            id: proj?.id
                        }, data: {
                            isStale: true,
                            s3Key: `projects/ + ${machine.userId} + / + ${machine.projectId}.zip`,
                        }
                    })
                }
            }
            fetch(`http://${machine.publicDnsName}:9095/store-project`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ userId: machine.userId, projectId: machine.projectId })
            })
            const cacheKey = `cache:user:${machine.userId!}:projects`;
            await redis.del(cacheKey)
            await redis.del(`ALL_MACHINES:${instanceId!}`)
            await redis.srem(`ALL_INSTANCES`, instanceId!)
            const termiInstancecommand = new TerminateInstanceInAutoScalingGroupCommand({
                InstanceId: machine.instanceId,
                ShouldDecrementDesiredCapacity: true
            })
            const deleteRes = await autoScalingClient.send(termiInstancecommand)
            console.log(deleteRes, "res of terminated Machine")
        }
    }

}, 210000);


// ===================================== DEV API
app.get("/test", (req, res) => {
    console.log("\n\n")
    console.log("**************** TEST ENDPOINT **************")
    res.json({ message: "Healthy" })
})
// ===================================== DEV API
app.get("/setDesiredCapacityTo1", (req, res) => {
    increaseDesiredCapacity(1)
    res.json({ message: "Desired capacity set to 1" })
})
// ===================================== ASSIGN SUB-DOMAIN
app.get('/resolve/:instanceId', async (req, res) => {
    const dns = await redis.get(`machine-${req.params.instanceId}`)
    if (!dns) return res.status(404).send('Not found')
    res.send(dns)
})
// ===================================== ASSIGN SUB-DOMAIN
app.get('/chat-history/:projectId', async (req, res) => {
    const { projectId } = req.params
    try {
        const project = await prisma.project.findFirst({
            where: {
                id: `${projectId}`
            }, include: {
                messages: true
            }
        })
        console.log(project?.messages)
        return res.json({ status: 200, messages: project?.messages })
    } catch (error) {
        console.error('Message:', error);
        res.status(500).json({ error: 'Internal server Error' });
    }
})
// ===================================== HEARTBEAT
app.get("/heartBeat/:instanceId", middleAuth, async (req: Request, res: Response) => {
    console.log("\n\n")
    console.log("**************** HEARTBEAT ENDPOINT **************")
    const { instanceId } = req.params
    try {
        const exists = await redis.exists(`ALL_MACHINES:${instanceId}`)
        if (exists === 0) {
            res.status(404).json({ error: "Machine not found" })
            return
        }
        await redis.hset(`ALL_MACHINES:${instanceId}`, { lastHeartBeat: Date.now() })
        res.json({})
        return
    } catch (error) {
        console.error('HEARTBEAT error:', error);
        res.status(500).json({ error: 'Internal server Error' });
    }
})
app.get("/verifyToken", middleAuth, (req, res) => {
    try {
        res.status(200).json({ message: "Token is valid" })
    } catch (err) {
        console.log("verifyToken:", err)
        res.json({
            status: 401, msg: "Token expired"
        })
    }
})
// ============================================================== ALL PROJECTS FOR USER
app.get("/fetchProjects", middleAuth, async (req, res) => {
    console.log("\n\n")
    console.log("**************** FETCH PROJECTS ENDPOINT **************")
    const cacheKey = `cache:user:${req.userId!}:projects`;

    try {
        const cachedProjects = await redis.get(cacheKey);
        if (cachedProjects) {
            console.log("Cache Hit");
            return res.status(200).json(JSON.parse(cachedProjects));
        }
        console.log("Cache Miss - Fetching from DB");
        console.log(req.userId)
        const allProjects = await prisma.project.findMany({
            where: {
                userId: req.userId as unknown as string
            }
        })
        await redis.set(cacheKey, JSON.stringify(allProjects), 'EX', 300);
        res.status(200).json(allProjects)
        return
    } catch (error) {
        console.error('fetchProjects:', error);
        res.status(401).json({ error: 'Invalid token' });
    }
})
// ============================================================== DELETE PROJECT
app.post("/deleteProject", middleAuth, async (req, res) => {
    // ???? USER MAX AND/OR AI PROJECT SHOULD BE DECREASED AS WELL
    try {
        console.log("\n\n")
        console.log("**************** DELETE ENDPOINT **************")
        const machine: machine = req.body
        const foundProject = await prisma.project.findFirst({
            where: {
                instanceId: machine.instanceId
            }
        })
        if (foundProject) {
            // ====== FOR PRODUCTION BRING THIS BACK=====
            await fetch(`http://${machine.publicDnsName}:9095/clean-machine`)
            if (foundProject.id) {
                await prisma.file.deleteMany({
                    where: { projectId: foundProject.id }
                })
                await prisma.message.deleteMany({
                    where: {
                        projectId: foundProject.id
                    }
                })
                await prisma.project.delete({
                    where: {
                        id: foundProject?.id
                    }
                })
            }
        }
        await redis.del(`ALL_MACHINES:${machine.instanceId!}`)
        await redis.srem(`ALL_INSTANCES`, machine.instanceId!)
        const cacheKey = `cache:user:${req.userId!}:projects`;
        await redis.del(cacheKey);
        const termiInstancecommand = new TerminateInstanceInAutoScalingGroupCommand({
            InstanceId: machine.instanceId,
            ShouldDecrementDesiredCapacity: true
        })
        await autoScalingClient.send(termiInstancecommand)
        res.status(200).json({ msg: "Project Deleted Successfully" })
        return
    } catch (error) {
        console.error('deleteProject:', error);
        res.status(401).json({ error: 'Invalid token' });
    }

})
// =========================================================== ASSIGN STALE
app.post("/assign-stale", middleAuth, async (req, res) => {
    console.log("\n\n")
    console.log("************** STALE PROJECT ASSIGN *****************")
    try {
        const cacheKey = `cache:user:${req.userId!}:projects`;
        await redis.del(cacheKey);
        const machine = req.body
        if (!machine) {
            console.log("WRONG payload = " + machine)
            res.status(405).json({ msg: "Unauthorized Access" })
            return
        }
        let foundMachine;
        const ALL_INSTANCES = await redis.smembers('ALL_INSTANCES')

        for (const instanceId of ALL_INSTANCES) {
            const claimed = await redis.hsetnx(`ALL_MACHINES:${instanceId}`, "userId", req.userId!);
            if (claimed === 1) {
                const singleMachine = await redis.hgetall(`ALL_MACHINES:${instanceId}`)
                if (Object.keys(singleMachine).length === 0) {
                    await redis.hdel(`ALL_MACHINES:${instanceId}`, "userId")
                    continue;
                }

                foundMachine = {
                    ...singleMachine,
                    isUsed: "true",
                    projectType: machine.projectType!,
                    assignedAt: machine.assignedAt,
                    userId: req.userId!,
                    projectName: machine.projectName!,
                    projectId: machine.projectId!,
                    lastHeartBeat: Date.now(),
                    instanceId: singleMachine.instanceId,
                    publicDnsName: singleMachine.publicDnsName
                };

                await redis.hset(`ALL_MACHINES:${instanceId}`, foundMachine);
                break
            }
        }
        if (foundMachine === undefined) {
            let usedMachines = 0
            for (const instanceId of ALL_INSTANCES) {
                const singleMachine = await redis.hgetall(`ALL_MACHINES:${instanceId}`)
                if (Object.keys(singleMachine).length === 0)
                    continue;
                if (singleMachine.isUsed == 'true') {
                    usedMachines += 1;
                }
            }
            increaseDesiredCapacity(usedMachines + 2)
            res.status(405).json({
                message: "We're spinning up a workspace for you, please wait 30 seconds and try again"
            })
            return
        }
        fetch(`http://${foundMachine.publicDnsName}:9095/restore-project`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ userId: machine.userId, projectId: machine.projectId })
        })
        await prisma.project.update({
            where: {
                id: machine.id!
            }, data: {
                isStale: false, s3Key: ""
            }
        })
        let usedMachines = 0
        for (const instanceId of ALL_INSTANCES) {
            const singleMachine = await redis.hgetall(`ALL_MACHINES:${instanceId}`)
            if (Object.keys(singleMachine).length === 0)
                continue;
            if (singleMachine.isUsed == 'true') {
                usedMachines += 1;
            }
        }
        increaseDesiredCapacity(usedMachines + 2)
        res.json(foundMachine)
        return
    } catch (error) {
        console.error('assign stale:', error);
        res.status(401).json({ error: 'Invalid token' });
    }
})
// ============= UPDATE ALL FILES =============
app.post("/updateFiles", async (req, res) => {
    try {
        console.log("\n\n**************** SYNC FILETREE ENDPOINT **************")
        const { fileTree, projectId } = req.body;
        const project = await prisma.project.update({
            where: { id: projectId }, data: { fileTree: fileTree }
        })

        await indexChangedFiles(project, fileTree);

        return res.status(200).json({
            project,
        });
    } catch (error) {
        console.log("update files:", error);
        return res.status(500).json({
            error: error,
        });
    }
})

// ============= NEW FILE FROM PARASITE =============
app.post("/createFile", async (req, res) => {
    try {
        console.log("\n\n")
        console.log("**************** CREATE FILE ENDPOINT **************")
        const { folderPath, projectId, fileName } = req.body;
        const fileTree = await projectService.createFile({
            projectId,
            folderPath,
            fileName,
        });
        res.status(200).json({ fileTree });
    } catch (err) {
        console.error("createFile", err); // ← add this to see the REAL error in your logs
        res.status(400).json({ error: err });
    }
})
// ============= NEW FOLDER FROM PARASITE =============
app.post("/createFolder", async (req, res) => {
    try {
        console.log("\n\n")
        console.log("**************** CREATE FOLDER ENDPOINT **************")
        const { folderPath, projectId, folderName } = req.body;
        const fileTree = await projectService.createFolder({
            projectId,
            folderPath,
            folderName,
        });
        res.status(200).json({ fileTree });
    } catch (err) {
        console.log("createFolder: ", err)
        res.status(400).json({ error: err });
    }
})
// ============= DELETE ITEM FROM PARASITE =============
app.post("/deleteNode", async (req, res) => {
    try {
        console.log("\n\n")
        console.log("**************** DELETE ENDPOINT **************")
        const { folderPath, projectId } = req.body;
        const fileTree = await projectService.deleteItem({  // == AI NEED UPDATE ?? ==
            projectId,
            path: folderPath
        });
        res.status(200).json({ fileTree });
    } catch (err) {
        console.log("deleteNode: ", err)
        res.status(400).json({ error: err });
    }
})

function sanitizeBranch(raw?: string): string {
    const topic = String(raw ?? "")
        .toLowerCase()
        .replace(/^kanvas\//, "")
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 50);
    return `kanvas/${topic || Date.now()}`;
}

async function saveAiMsg(projectId: string, msg: string, replyTo: string) {
    return prisma.message.create({
        data: {
            isAi: true,
            replyTo: replyTo,
            msg,
            projectId,
        },
    });
}
function buildPushResult(result: any, plan: { branch: string }) {
    switch (result?.status) {
        case "pushed":
            return `Pushed${result.commit ? ` \`${result.commit}\`` : ""} to \`${plan.branch}\`.`;
        case "up_to_date":
            return `\`${plan.branch}\` on GitHub already has everything in your workspace, so there was nothing new to push.`;
        case "behind":
            return "GitHub has newer changes on that branch than your workspace, so I didn't push. Want me to pull first?";
        case "auth_failed":
            return "GitHub access expired. Please reconnect GitHub and try again.";
        case "no_remote":
            return "This project isn't linked to a GitHub repository yet. Connect a repo first, then try again.";
        default:
            return "I couldn't push your changes. Please try again in a moment.";
    }
}
// ===================== SEND MSG ====================
app.post("/send-message", middleAuth, async (req, res) => {
    console.log("\n\n")
    console.log("**************** SEND MSG ENDPOINT **************")
    const { msg, projectId }: { msg: string, projectId: string } = req.body
    console.log(msg)
    const usrMsg = await prisma.message.create({
        data: {
            projectId: projectId,
            msg: msg,
        }
    })
    const project = await prisma.project.findFirst({
        where: {
            id: projectId
        }
    })
    const pendingKey = `pendingPush:${req.userId}:${projectId}`;
    const pending = await redis.getdel(pendingKey);
    if (pending) {
        const isYes = /^\s*(yes|y|yep|yeah|confirm|go ahead|do it)\s*[.!]*\s*$/i.test(msg);
        const isNo = /^\s*(no|n|nope|cancel|stop)\s*[.!]*\s*$/i.test(msg);

        if (isYes) {
            const plan = JSON.parse(pending);
            const token = await getGithubToken(req.userId!);
            if (!token) {
                return res.json({ aiMsg: await saveAiMsg(projectId, "Connect your GitHub account first, then ask me to push again.", usrMsg.id) });
            }
            const apiRes = await fetch(`http://${project?.publicDnsName}:9095/git-push`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ token, ...plan })
            })
            const result = await apiRes.json();
            return res.json({ aiMsg: await saveAiMsg(projectId, buildPushResult(result, plan), usrMsg.id) });
        }
        if (isNo) {
            return res.json({ aiMsg: await saveAiMsg(projectId, "Okay, cancelled. Nothing was pushed.", usrMsg.id) });
        }
        // anything else is a new request; the old plan is already dropped, carry on below
    }


    const prompt = msg.replace(/@kanvas/gi, "").trim();
    const relevantFiles = await findRelevantFiles(projectId, prompt)

    // Fetch all past messages for this project (excluding the one just saved)
    const pastMessages = await prisma.message.findMany({
        where: { projectId, id: { not: usrMsg.id } },
        orderBy: { createdAt: "asc" },
        select: { isAi: true, msg: true },
    });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const sendEvent = (data: unknown) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
        const aiResult = await generateResult({
            prompt,
            projectName: project?.projectName!,
            contextFiles: relevantFiles,
            messages: pastMessages,
            onChunk: (token) => sendEvent({ type: "chunk", token }),
        });

        if (aiResult.gitPush) {
            const plan = {
                message: String(aiResult.gitPush.message || "Update from Kanvas").replace(/\s+/g, " ").trim().slice(0, 100),
                branch: sanitizeBranch(aiResult.gitPush.branch),
                openPr: aiResult.gitPush.openPr === true,
            };
            await redis.set(pendingKey, JSON.stringify(plan), "EX", 600);
            const aiMsg = await saveAiMsg(
                projectId,
                `I'll commit your changes ("${plan.message}") and push to branch \`${plan.branch}\`${plan.openPr ? ", then open a pull request" : ""}. Reply **yes** to confirm or **no** to cancel.`,
                usrMsg.id
            );
            sendEvent({ type: "done", aiMsg });
            res.end();
            return;
        }

        const mergedFileTree = mergeFileTrees(project?.fileTree!, aiResult.fileTree || {})
        await prisma.project.update({
            where: {
                id: projectId
            }, data: {
                fileTree: mergedFileTree
            }
        })
        fetch(`http://${project?.publicDnsName}:9095/update-files`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ mergedFileTree: mergedFileTree })
        })
        await indexChangedFiles(project, aiResult.fileTree || {})
        const aiMsg = await prisma.message.create({
            data: {
                isAi: true, replyTo: usrMsg.id, msg: aiResult.text, projectId
            }
        })
        sendEvent({ type: "done", aiMsg });
        res.end();
    } catch (err) {
        console.error("Send message stream error:", err);
        sendEvent({ type: "error", message: "Something went wrong while generating the response." });
        res.end();
    }
})
// ============================================================== ASSIGN PROJECT
app.get("/assign/:projName", middleAuth, async (req, res) => {
    const cacheKey = `cache:user:${req.userId!}:projects`;
    try {
        console.log("\n\n")
        console.log("******************* ASSIGN METHOD ***************")

        await redis.del(cacheKey);
        const { projName } = req.params;
        const { proType } = req.query
        const user = await prisma.user.findFirst({
            where: {
                id: req.userId as unknown as string
            }, include: {
                projects: true
            }
        })
        if (user) {
            if (user.id) {
                const projects = await prisma.project.findMany({ where: { userId: user?.id } })
                console.log(projects, "user projects")
                if (projects.length! >= user?.maxProject!) {
                    res.status(405).json({
                        message: "Free plan limit reached. Either delete a project or upgrade to premium.",
                    })
                    return
                }
                let aiCurrentCount = 0;
                projects.map((elem) => {
                    if (elem.projectType == 'AI') {
                        aiCurrentCount = aiCurrentCount + 1;
                    }
                })
                if (proType == 'AI' && aiCurrentCount >= user.maxAiProjectCnt) {
                    res.status(405).json({
                        message: "Free plan AI Project limit reached. Either delete a AI project or upgrade to premium.",
                    })
                    return
                }
                if (proType == 'AI Agent' && aiCurrentCount >= user.maxAIAgentProjectCnt) {
                    res.status(405).json({
                        message: "Free plan AI Agent Project limit reached. Either delete a AI Agent project or upgrade to premium.",
                    })
                    return
                }
                let machine;
                let machinePublicDNSName;
                const ALL_INSTANCES = await redis.smembers('ALL_INSTANCES')
                console.log(ALL_INSTANCES, "ALL_MACHINES")
                let newProject = null
                for (const instanceId of ALL_INSTANCES) {
                    const claimed = await redis.hsetnx(`ALL_MACHINES:${instanceId}`, "userId", req.userId!);
                    if (claimed === 1) {
                        const singleMachine = await redis.hgetall(`ALL_MACHINES:${instanceId}`)
                        if (Object.keys(singleMachine).length === 0) {
                            await redis.hdel(`ALL_MACHINES:${instanceId}`, "userId")
                            continue;
                        }
                        machinePublicDNSName = singleMachine.publicDnsName!
                        console.log(req.userId, "check")
                        newProject = await prisma.project.create({
                            data: {
                                ip: singleMachine.ip!,
                                publicDnsName: singleMachine.publicDnsName!,
                                s3Key: "",
                                instanceId: singleMachine.instanceId!,
                                isUsed: true,
                                projectType: proType as string,
                                assignedAt: new Date().toISOString(),
                                userId: req.userId!,
                                projectName: projName as string,
                            }
                        })
                        machine = {
                            ...singleMachine,
                            isUsed: "true",
                            projectType: proType as string,
                            assignedAt: new Date().toISOString(),
                            userId: req.userId!,
                            lastHeartBeat: Date.now().toString(),
                            projectName: projName as string,
                            projectId: newProject.id,
                            instanceId: singleMachine.instanceId
                        };

                        await redis.hset(`ALL_MACHINES:${instanceId}`, machine);
                        break
                    }
                }
                if (machine === undefined) {
                    let usedMachines = 0
                    for (const instanceId of ALL_INSTANCES) {
                        const singleMachine = await redis.hgetall(`ALL_MACHINES:${instanceId}`)
                        if (Object.keys(singleMachine).length === 0)
                            continue;
                        if (singleMachine.isUsed == 'true') {
                            usedMachines += 1;
                        }
                    }
                    increaseDesiredCapacity(usedMachines + 2)
                    res.status(405).json({
                        message: "We're spinning up a workspace for you, please wait 30 seconds and try again"
                    })
                    return
                }
                console.log(proType, "proType-----1")
                if (proType == 'AI Agent') {
                    const token = await getGithubToken(machine.userId);
                    console.log(token, "token-----1")
                    console.log(machinePublicDNSName, "machinePublicDNSName-----1")
                    const row = await prisma.githubConnection.findUnique({ where: { userId: getUserId(req) } });

                    fetch(`http://${machinePublicDNSName}:9095/git-clone`, {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({ token, fullName: row?.githubLogin + '/' + projName, projectId: machine.projectId, userName: row?.githubName, userEmail: row?.githubEmail })
                    })
                } else {
                    fetch(`http://${machinePublicDNSName}:9095/register-project/${machine?.projectId}`)
                }
                let usedMachines = 0
                for (const instanceId of ALL_INSTANCES) {
                    const singleMachine = await redis.hgetall(`ALL_MACHINES:${instanceId}`)
                    if (Object.keys(singleMachine).length === 0)
                        continue;
                    if (singleMachine.isUsed == 'true') {
                        usedMachines += 1;
                    }
                }
                increaseDesiredCapacity(usedMachines + 2)
                res.json(machine)
                return
            }
        }
    } catch (error) {
        console.error('Assign project:', error);
        res.status(401).json({ error: 'Invalid token' });
    }
})
// ============================================================= GOOGLE AUTH
app.post("/v0/api/google", async (req: Request, res: Response) => {
    try {
        console.log("\n\n")
        console.log("**************** GOOGLE AUTH ENDPOINT **************")
        const { token } = req.body;

        if (!token) {
            return res.status(400).json({ error: 'Token is required' });
        }
        const ticket = await client.verifyIdToken({
            idToken: token,
            audience: process.env.GOOGLE_CLIENT_ID ?? "",
        });
        const payload = ticket.getPayload() as GoogleTokenPayload;
        if (!payload || !payload.email) {
            return res.status(400).json({ error: 'Invalid token' });
        }
        const { email, name, picture, sub: googleId } = payload;
        let User = await prisma.user.findFirst({ where: { email } });
        const user = {
            id: googleId,
            email,
            name,
            picture,
        };

        if (User) {

        } else {
            User = await prisma.user.create({ data: { email, password: googleId as unknown as string } });
        }
        const jwtToken = jwt.sign(
            { id: User.id.toString() },
            process.env.SECRET_KEY!, {
            expiresIn: "4h"
        }
        );
        return res.status(200).json({
            success: true,
            token: jwtToken,
            user,
        });
    } catch (error) {
        console.error('Google auth error:', error);
        res.status(401).json({ error: 'Invalid token' });
    }
})

// ============================================================== LOGOUT
app.get("/logout", async (req: Request, res: Response) => {
    try {
        console.log("\n\n")
        console.log("**************** LOGOUT ENDPOINT **************")
        const refToken = req.cookies.refToken
        if (!refToken) {
            return res.json({
                msg: "Token Not Found", status: 401
            })
        }
        let token = req.header('Token') as string;
        if (!token) {
            return res.status(403).json({ error: "Authentication token required" })
        }
        const currSession = await prisma.session.findFirst({
            where: {
                revoked: false, refToken
            }
        })
        if (!currSession) {
            console.log("Session with refreshToken not found")
            return res.json({ status: 401, msg: "InValid Token" })
        }
        currSession.revoked = true
        await prisma.session.update({
            where: { id: currSession.id },
            data: {
                revoked: false
            }
        })
        await redis.set(`blackList:${token}`, 1, "EX", 15 * 60)
        res.json({ status: 200, msg: "Logged Out SeccessFully" })
    } catch (err) {
        console.log(err);
        res.status(500).json({ err })
        return
    }
})
// ============================================================== ROTATE TOKEN - NOT IN USE ❌
app.get("/rotate-token", async (req: Request, res: Response) => {
    try {
        console.log("\n\n")
        console.log("**************** ROTATE TOKEN ENDPOINT **************")
        const refToken = req.cookies.refToken
        if (!refToken) {
            return res.json({
                msg: "Token Not Found", status: 401
            })
        }
        const currSession = await prisma.session.findFirst({
            where: {
                revoked: false, refToken
            }
        })
        if (!currSession) {
            console.log("Session with refreshToken not found")
            return res.json({ status: 401, msg: "InValid Token" })
        }
        const payload = jwt.verify(refToken, process.env.SECRET_KEY as string)
        const newAccessToken = jwt.sign(payload as string, process.env.SECRET_KEY as string, { expiresIn: "7d" })
        const newRefToken = jwt.sign(payload as string, process.env.SECRET_KEY as string, { expiresIn: "7d" })
        await prisma.session.update({
            where: { id: currSession.id },
            data: {
                refToken: newRefToken
            }
        })
        res.cookie("refToken", newRefToken)
        console.log(refToken)
        res.json({ status: 200, token: newAccessToken })
    } catch (err) {
        console.log("ROTATE TOKEN:", err);
        res.status(500).json({ err })
        return
    }
})

// ============================================================== LOGIN
app.post("/login", async (req, res) => {
    const { email, password } = req.body;
    try {
        console.log("\n\n")
        console.log("**************** LOGIN ENDPOINT **************")
        const user = await prisma.user.findFirst({
            where: {
                email, password
            }
        })
        if (user) {
            let refToken = jwt.sign({ id: user.id.toString() }, process.env.SECRET_KEY as string, { expiresIn: "7d" });
            await prisma.session.create({
                data: {
                    ip: req.ip!, userAgent: req.headers['user-agent']!, userId: user.id, refToken
                }
            })
            res.cookie("refToken", refToken, { maxAge: 7 * 60 * 60 * 24 * 1000 })
            let accessToken = jwt.sign({ id: user.id.toString() }, process.env.SECRET_KEY as string, { expiresIn: "7d" });
            res.status(200).json({
                msg: "Login Successfully",
                token: accessToken,
                name: user.email
            })
            return
        } else {
            res.status(405).json({
                msg: "Incorrect email or password"
            })
            return
        }
    } catch (err) {
        console.log("login:", err);
        res.status(500).json({ err })
        return
    }
})
// ==================================================================== SIGNIN
app.post("/signIn", async (req, res) => {
    const { email, password } = req.body;
    try {
        console.log("\n\n")
        console.log("**************** SIGNIN ENDPOINT **************")
        const user = await prisma.user.findFirst({
            where: {
                email: email
            }
        })
        if (user) {
            res.status(405).json({
                msg: "Account already exist, Please login"
            })
            return
        } else {
            await prisma.user.create({ data: { email, password } })
            res.status(201).json({
                msg: "Account created successfully"
            })
            return
        }
    } catch (err) {
        console.log("signIn:", err);
        res.status(500).json({ err })
        return
    }
})

app.listen(process.env.PORT || 9092, () => {
    console.log("App is running at " + (process.env.PORT || 9092))
})